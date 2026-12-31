const sdk = require('@defillama/sdk');
const { request, gql } = require('graphql-request');
const axios = require('axios');

const utils = require('../utils');
const { EstimatedFees } = require('./estimateFee.ts');
const getOnchainPools = require('./onchain');
const { addMerklRewardApy } = require('../merkl/merkl-additional-reward');

// tvl values each reserve at the coins.llama.fi price. when the pool's own price is far from those prices, the tvl
// rests on a stale or manipulated price, or on liquidity nobody can trade against: polygon VOLLAR-USDT 1% on
// 2026-11-23 held 211M VOLLAR and 5.5k USDT, priced at a stale $0.22 per VOLLAR (the pool said $0.0000025), so
// it published $46.4m of tvl and a 9,907% apy. skip those pools, using the same 2x bound as uniswap-v4.
const MAX_PRICE_DIVERGENCE = 2;
const poolPriceMatchesPrices = (p) => {
  // one-sided pools are valued from the priced token only
  if (!p.price0 || !p.price1) return true;
  const sqrtPrice = Number(p.sqrtPriceX96) / 2 ** 96;
  const decimalsShift = Number(p.token0.decimals) - Number(p.token1.decimals);
  const poolPrice = sqrtPrice ** 2 * 10 ** decimalsShift;
  const ratio = poolPrice / (p.price0 / p.price1);
  return ratio <= MAX_PRICE_DIVERGENCE && ratio >= 1 / MAX_PRICE_DIVERGENCE;
};
const withPoolPriceFallback = (p) => {
  const missingPrice0 = p.price0 === undefined;
  const missingPrice1 = p.price1 === undefined;
  if (missingPrice0 === missingPrice1) return p;
  if (!(Number(p.reserve0) > 0 && Number(p.reserve1) > 0)) return p;

  const sqrtPrice = Number(p.sqrtPriceX96) / 2 ** 96;
  const decimalsShift = Number(p.token0.decimals) - Number(p.token1.decimals);
  const poolPrice = sqrtPrice ** 2 * 10 ** decimalsShift;
  if (!Number.isFinite(poolPrice) || poolPrice <= 0) return p;

  const price0 = missingPrice0 ? p.price1 * poolPrice : p.price0;
  const price1 = missingPrice1 ? p.price0 / poolPrice : p.price1;
  return {
    ...p,
    price0,
    price1,
    totalValueLockedUSD:
      Number(p.reserve0) * price0 + Number(p.reserve1) * price1,
  };
};

const chains = {
  ethereum: sdk.graph.modifyEndpoint(
    '5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV'
  ),
  polygon: sdk.graph.modifyEndpoint(
    '3hCPRGf4z88VC5rsBKU5AA9FBBq5nF3jbKJG7VZCbhjm'
  ),
  arbitrum: sdk.graph.modifyEndpoint(
    'Fo8QBLpEGfXHWkGMD3jSM4vVLk4JxvxxQD3v3U4fsrbh'
  ),
  optimism: sdk.graph.modifyEndpoint(
    '49LkWjoVKd3bM9ZrMdFgYkjaCuVj4ExZttQi6XfbcPpG'
  ),
  celo: sdk.graph.modifyEndpoint(
    '6thLVqcdLLqhRKy1BzRn34VkfaQ1xfgt1m6eyPNM4e26'
  ),
  avax: sdk.graph.modifyEndpoint(
    'GVH9h9KZ9CqheUEL93qMbq7QwgoBu32QXQDPR6bev4Eo'
  ),
  bsc: sdk.graph.modifyEndpoint('GcKPSgHoY42xNYVAkSPDhXSzi6aJDRQSKqBSXezL47gV'),
  base: sdk.graph.modifyEndpoint(
    '43Hwfi3dJSoGpyas9VwNoDAv55yjgGrPpNSmbQZArzMG'
  ),
};

const POOL_PAGE_SIZE = 1000;
const MAX_EXTRA_POOL_PAGES = 2;

const query = gql`
  query Pools($skip: Int!, $block: Int!) {
    pools(first: ${POOL_PAGE_SIZE}, skip: $skip, orderBy: totalValueLockedUSD, orderDirection: desc, block: {number: $block}) {
      id
      totalValueLockedUSD
      totalValueLockedToken0
      totalValueLockedToken1
      volumeUSD
      volumeToken0
      volumeToken1
      feeTier
      liquidity
      token0 {
        symbol
        id
        decimals
      }
      token1 {
        symbol
        id
        decimals
      }
    }
  }
`;

const queryPrior = gql`
  query PoolsPrior($skip: Int!, $block: Int!) {
    pools(first: ${POOL_PAGE_SIZE}, skip: $skip, orderBy: totalValueLockedUSD, orderDirection: desc, block: {number: $block}) {
      id
      volumeUSD
      volumeToken0
      volumeToken1
    }
  }
`;

const queryPoolVolumesById = gql`
  query PoolVolumesById($ids: [ID!]!, $block: Int!) {
    pools(first: 1000, where: { id_in: $ids }, block: { number: $block }) {
      id
      volumeUSD
      volumeToken0
      volumeToken1
    }
  }
`;

const fetchPoolsPage = async (url, query, block, skip) => {
  const { pools } = await request(url, query, { block, skip });
  return pools;
};

// The subgraph prices an untracked token at zero, while utils.tvl values a
// one-sided pool from its priced side doubled. Fetch the next page(s) down to
// half the 1000th pool's subgraph TVL so those pools are not dropped at the
// page boundary.
const fetchCurrentPools = async (url, query, block) => {
  const firstPage = await fetchPoolsPage(url, query, block, 0);
  if (firstPage.length < POOL_PAGE_SIZE) return firstPage;

  const cutoff = Number(firstPage[firstPage.length - 1].totalValueLockedUSD);
  const threshold = Math.max(cutoff / 2, utils.MIN_TVL_USD / 2);
  if (cutoff < threshold) return firstPage;

  const pools = [...firstPage];
  let skip = POOL_PAGE_SIZE;
  for (let page = 0; page < MAX_EXTRA_POOL_PAGES; page++) {
    const nextPage = await fetchPoolsPage(url, query, block, skip);
    pools.push(
      ...nextPage.filter((p) => Number(p.totalValueLockedUSD) >= threshold)
    );
    if (
      nextPage.length < POOL_PAGE_SIZE ||
      Number(nextPage[nextPage.length - 1].totalValueLockedUSD) < threshold
    ) {
      break;
    }
    skip += POOL_PAGE_SIZE;
  }
  return pools;
};

const fetchPoolVolumesById = async (url, ids, block) => {
  const pools = [];
  for (let index = 0; index < ids.length; index += 200) {
    const batch = ids.slice(index, index + 200);
    const { pools: batchPools } = await request(url, queryPoolVolumesById, {
      ids: batch,
      block,
    });
    pools.push(...batchPools);
  }
  return pools;
};

const topLvl = async (
  chainString,
  url,
  query,
  queryPrior,
  version,
  timestamp,
  stablecoins
) => {
  try {
    const timestampForBlocks =
      timestamp != null ? Number(timestamp) : Math.floor(Date.now() / 1000);
    const [[block, blockPrior], [blockPrior7d]] = await Promise.all([
      utils.getBlocks(chainString, timestamp, [url]),
      utils.getBlocksByTime([timestampForBlocks - 604800], chainString),
    ]);

    // pull data
    let [dataNow, dataPrior, dataPrior7d] = await Promise.all([
      fetchCurrentPools(url, query, block),
      fetchPoolsPage(url, queryPrior, blockPrior, 0),
      // Base subgraphs prune to under 7 days of history at 0.2s blocks.
      fetchPoolsPage(url, queryPrior, blockPrior7d, 0).catch((e) => {
        console.error(
          `${chainString}: no 7d prior data, skipping apyBase7d: ${e.message}`
        );
        return null;
      }),
    ]);

    // uni v3 subgraph reserves values are wrong!
    // instead of relying on subgraph values, gonna pull reserve data from contracts
    // new tvl calc
    // let
    if (chainString === 'base') {
      const excludeTokens = [
        '0xb50721bcf8d664c30412cfbc6cf7a15145234ad1',
        '0x4d224452801aced8b2f0aebe155379bb5d594381',
        '0x7ceb23fd6bc0add59e62ac25578270cff1b9f619',
        '0x385eeac5cb85a38a9a07a70c73e0a3271cfb54a7',
        '0x4701f80124f5ebf6846a43929b22a917bc30b2ca',
        '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
      ];
      dataNow = dataNow.filter(
        (p) =>
          !excludeTokens.some((i) => i === p.token0.id || i === p.token1.id)
      );
    }

    const balanceCalls = [];
    for (const pool of dataNow) {
      balanceCalls.push({
        target: pool.token0.id,
        params: pool.id,
      });
      balanceCalls.push({
        target: pool.token1.id,
        params: pool.id,
      });
    }

    const tokenBalances = await sdk.api.abi.multiCall({
      abi: 'erc20:balanceOf',
      calls: balanceCalls,
      chain: chainString,
      permitFailure: true,
    });

    const balancesByPool = tokenBalances.output.reduce((acc, item) => {
      const poolId = item.input.params[0];
      if (!acc[poolId]) acc[poolId] = {};
      acc[poolId][item.input.target.toLowerCase()] = item.output;
      return acc;
    }, {});

    dataNow = dataNow.map((p) => {
      const balances = balancesByPool[p.id];
      return {
        ...p,
        reserve0:
          balances[p.token0.id.toLowerCase()] /
          `1e${p.token0.decimals}`,
        reserve1:
          balances[p.token1.id.toLowerCase()] /
          `1e${p.token1.decimals}`,
      };
    });

    // balance calls not working on the uni v3 avax contracts
    if (chainString === 'avax') {
      dataNow = dataNow.map((p) => ({
        ...p,
        reserve0: Number(p.totalValueLockedToken0),
        reserve1: Number(p.totalValueLockedToken1),
      }));
    }

    // calculate tvl
    dataNow = await utils.tvl(dataNow, chainString);

    // to reduce the nb of subgraph calls for tick range, we apply the lb db filter in here
    dataNow = dataNow.filter(
      (p) => p.totalValueLockedUSD >= utils.MIN_TVL_USD
    );

    // with the fee switch on, the pool sends 1/feeProtocol of each swap fee to the
    // protocol, so lps only earn the rest. token0's fee is the low nibble, token1's the
    // high one. uniswap sets both to the same value, take the larger like uniswap-v4
    const { output: slot0s } = await sdk.api.abi.multiCall({
      abi: 'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
      calls: dataNow.map((p) => ({ target: p.id })),
      chain: chainString,
    });
    const share = (n) => (n ? 1 / n : 0);
    dataNow = dataNow
      .map((p, i) => {
        const feeProtocol = Number(slot0s[i].output.feeProtocol);
        const protocolFeeShare = Math.max(
          share(feeProtocol & 0xf),
          share(feeProtocol >> 4)
        );
        return {
          ...p,
          lpFeeShare: 1 - protocolFeeShare,
          sqrtPriceX96: slot0s[i].output.sqrtPriceX96,
        };
      })
      .map(withPoolPriceFallback)
      .filter(poolPriceMatchesPrices);
    // add the symbol for the stablecoin (we need to distinguish btw stable and non stable pools
    // so we apply the correct tick range)
    dataNow = dataNow.map((p) => {
      const symbol = `${p.token0.symbol}-${p.token1.symbol}`;
      const stablecoin = utils.checkStablecoin(
        { ...p, symbol: utils.formatSymbol(symbol) },
        stablecoins
      );
      return {
        ...p,
        symbol,
        stablecoin,
      };
    });

    // calc apy (note: old way of using 24h fees * 365 / tvl. keeping this for now) and will store the
    // new apy calc as a separate field
    // note re arbitrum: their subgraph is outdated (no tick data -> no uni v3 style apy calc)
    const priorIds = new Set(dataPrior.map((p) => p.id));
    const missingPriorIds = dataNow
      .map((p) => p.id)
      .filter((id) => !priorIds.has(id));
    const prior7dIds = dataPrior7d
      ? new Set(dataPrior7d.map((p) => p.id))
      : null;
    const missingPrior7dIds = dataPrior7d
      ? dataNow.map((p) => p.id).filter((id) => !prior7dIds.has(id))
      : [];
    const [extraPrior, extraPrior7d] = await Promise.all([
      missingPriorIds.length
        ? fetchPoolVolumesById(url, missingPriorIds, blockPrior)
        : [],
      dataPrior7d && missingPrior7dIds.length
        ? fetchPoolVolumesById(url, missingPrior7dIds, blockPrior7d)
        : [],
    ]);
    if (extraPrior.length) dataPrior = dataPrior.concat(extraPrior);
    if (dataPrior7d && extraPrior7d.length) {
      dataPrior7d = dataPrior7d.concat(extraPrior7d);
    }

    dataNow = dataNow.map((el) =>
      utils.apy(el, dataPrior, dataPrior7d || [], version)
    );
    dataNow = dataNow.map((p) => ({
      ...p,
      apy1d: p.apy1d * p.lpFeeShare,
      apy7d: p.apy7d * p.lpFeeShare,
    }));

    const enableV3Apy = true;
    if (enableV3Apy && chainString !== 'arbitrum') {
      dataNow = dataNow.map((p) => ({
        ...p,
        token1_in_token0: p.price1 / p.price0,
      }));

      // assume an investment of 1e5 USD
      const investmentAmount = 1e5;

      // tick range
      const pct = 0.3;
      const pctStablePool = 0.001;

      dataNow = dataNow.map((p) => {
        if (!p.liquidity) {
          console.log(`No pool liquidity found for ${p.id}`);
          return { ...p, estimatedFee: null, apy7d: null };
        }

        const delta = p.stablecoin ? pctStablePool : pct;

        const priceAssumption = p.stablecoin ? 1 : p.token1_in_token0;

        const estimatedFee = EstimatedFees(
          priceAssumption,
          [p.token1_in_token0 * (1 - delta), p.token1_in_token0 * (1 + delta)],
          p.price1,
          p.price0,
          investmentAmount,
          p.token0.decimals,
          p.token1.decimals,
          p.feeTier,
          p.volumeUSD7d,
          p.liquidity
        );

        const apy7d =
          ((estimatedFee * 52) / investmentAmount) * 100 * p.lpFeeShare;

        return { ...p, estimatedFee, apy7d };
      });
    }

    return dataNow.map((p) => {
      const poolMeta = `${p.feeTier / 1e4}%`;
      const underlyingTokens = [p.token0.id, p.token1.id];
      const token0 = underlyingTokens === undefined ? '' : underlyingTokens[0];
      const token1 = underlyingTokens === undefined ? '' : underlyingTokens[1];
      const chain = chainString === 'ethereum' ? 'mainnet' : chainString;

      const feeTier = Number(poolMeta.replace('%', '')) * 10000;
      const url = `https://app.uniswap.org/positions/create/v3?currencyA=${token0}&currencyB=${token1}&chain=${chain}&fee={"feeAmount":${feeTier}}`;

      let symbol = p.symbol;
      if (
        chainString === 'arbitrum' &&
        underlyingTokens
          .map((t) => t.toLowerCase())
          .includes('0xff970a61a04b1ca14834a43f5de4533ebddb5cc8')
      ) {
        symbol = p.symbol.replace('USDC', 'USDC.e');
      }
      return {
        pool: p.id,
        chain: utils.formatChain(chainString),
        project: 'uniswap-v3',
        poolMeta,
        symbol,
        tvlUsd: p.totalValueLockedUSD,
        apyBase: p.apy1d,
        apyBase7d: dataPrior7d ? p.apy7d : undefined,
        underlyingTokens,
        url,
        volumeUsd1d: p.volumeUSD1d,
        volumeUsd7d: dataPrior7d ? p.volumeUSD7d : undefined,
      };
    });
  } catch (e) {
    console.log(chainString, e);
    return [];
  }
};

const main = async (timestamp = null) => {
  const stablecoins = (
    await axios.get(
      utils.proUrl('/stablecoins/stablecoins?includePrices=true')
    )
  ).data.peggedAssets.map((s) => s.symbol.toLowerCase());
  if (!stablecoins.includes('eur')) stablecoins.push('eur');
  if (!stablecoins.includes('3crv')) stablecoins.push('3crv');

  const dataPromise = Promise.all(
    Object.entries(chains).map(([chain, url]) => {
      console.log(chain);
      return topLvl(
        chain,
        url,
        query,
        queryPrior,
        'v3',
        timestamp,
        stablecoins
      );
    })
  );
  const [data, onchainPools] = await Promise.all([dataPromise, getOnchainPools()]);
  data.push(onchainPools);

  const pools = await addMerklRewardApy(
    data
      .flat()
      .filter(
        (p) =>
          utils.keepFinite(p) &&
          ![
            '0x0c6d9d0f82ed2e0b86c4d3e9a9febf95415d1b76',
            '0xc809d13e9ea08f296d3b32d4c69d46ff90f73fd8',
            '0x5a59e4e647a3acc42b01715f3a1d271c1f7e7aeb',
          ].includes(p.pool)
      )
      .filter((p) => !(p.tvlUsd > 1e7 && p.volumeUsd1d < 10)),
    'uniswap'
  );
  return pools;
};

module.exports = {
  protocolId: '2198',
  timetravel: false,
  apy: main,
};
