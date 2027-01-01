const sdk = require('@defillama/sdk');
const { request, gql } = require('graphql-request');
const axios = require('axios');

const utils = require('../utils');
const { addMerklRewardApy } = require('../merkl/merkl-additional-reward');
const { EstimatedFees, parseProtocolFees } = require('./estimateFee');
const { getCakeAprs, CAKE, chainIds } = require('./cakeReward');
const { EXPLORER_API, getExplorerData } = require('./explorer');

const chains = {
  ethereum: sdk.graph.modifyEndpoint(
    'CJYGNhb7RvnhfBDjqpRnD3oxgyhibzc7fkAMa38YV3oS'
  ),
  bsc: EXPLORER_API,
  polygon_zkevm:
    'https://api.studio.thegraph.com/query/45376/exchange-v3-polygon-zkevm/version/latest',
  era: 'https://api.studio.thegraph.com/query/45376/exchange-v3-zksync/version/latest',
  arbitrum: sdk.graph.modifyEndpoint(
    '251MHFNN1rwjErXD2efWMpNS73SANZN8Ua192zw6iXve'
  ),
  op_bnb: 'https://proxy-worker-dev.pancake-swap.workers.dev/opbnb-exchange-v3',
  linea:
    'https://graph-query.linea.build/subgraphs/name/pancakeswap/exchange-v3-linea',
  base: sdk.graph.modifyEndpoint(
    'BHWNsedAHtmTCzXxCCDfhPmm6iN9rxUhoRHdHKyujic3'
  ),
};

// Used when a chain's subgraph fails or returns no pools. The Graph's Base
// deployment currently answers every query with an indexer indexing_error; the
// PancakeSwap explorer API serves the same v3 pools (it only lists pools traded
// in the last 24 hours) and is already the BSC source.
const FALLBACK_SOURCES = {
  base: EXPLORER_API,
};

// Exclude tokens that inflate TVL
const BLACKLISTED_TOKENS = {
  bsc: [
    '0x5f980533b994c93631a639deda7892fc49995839', // COSA – $25.8M TVL but only ~$20K of real liquidity. @todo remove pricing from coins API
    '0x04e3e226bedfd57252198443561b57c0a6456e9b', // FAYA – ~$0.93M of FAYA vs ~$3k WBNB in its only pool, ~$20/day volume
  ],
};

const cakeByFormatChain = Object.keys(chains).reduce((acc, chain) => {
  acc[utils.formatChain(chain)] = CAKE[chain];
  return acc;
}, {});

const query = gql`
  {
    pools(first: 1000, orderBy: totalValueLockedUSD, orderDirection: desc block: {number: <PLACEHOLDER>}) {
      id
      totalValueLockedToken0
      totalValueLockedToken1
      volumeUSD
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
  {
    pools( first: 1000 orderBy: totalValueLockedUSD orderDirection:desc block: {number: <PLACEHOLDER>}) {
      id
      volumeUSD
    }
  }
`;

const dayVolumes = async (url, ids, date) => {
  const { poolDayDatas } = await request(
    url,
    gql`{ poolDayDatas(first: 1000, where: { date: ${date}, pool_in: ${ids} }) { pool { id } volumeUSD } }`
  );
  return Object.fromEntries(
    poolDayDatas.map((d) => [d.pool.id, Number(d.volumeUSD)])
  );
};

const priorFromDayData = async (url, pools, timestamp, days) => {
  const yesterday = Math.floor(timestamp / 86400) * 86400 - 86400;
  const ids = JSON.stringify(pools.map((p) => p.id));
  const daily = await Promise.all(
    [...Array(days).keys()].map((i) =>
      dayVolumes(url, ids, yesterday - i * 86400)
    )
  );
  return pools.map((p) => ({
    id: p.id,
    volumeUSD:
      Number(p.volumeUSD) - daily.reduce((sum, d) => sum + (d[p.id] ?? 0), 0),
  }));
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
    let dataNow, dataPrior, dataPrior7d;
    if (url === EXPLORER_API) {
      const explorerData = await getExplorerData(chainString);
      ({ dataNow, dataPrior, dataPrior7d } = explorerData);
    } else {
      const timestampForBlocks =
        timestamp != null ? Number(timestamp) : Math.floor(Date.now() / 1000);
      const [[block, blockPrior], [blockPrior7d]] = await Promise.all([
        utils.getBlocks(chainString, timestamp, [url]),
        utils.getBlocksByTime([timestampForBlocks - 604800], chainString),
      ]);

      // pull data
      let queryC = query;
      let queryPriorC = queryPrior;
      [dataNow, dataPrior, dataPrior7d] = await Promise.all([
        request(url, queryC.replace('<PLACEHOLDER>', block)),
        request(url, queryPriorC.replace('<PLACEHOLDER>', blockPrior)).catch(
          (e) => {
            console.error(`${chainString}: no 1d prior data, using yesterday's poolDayDatas: ${e.message}`);
            return { pools: null };
          }
        ),
        // Base subgraphs prune to under 7 days of history at 0.2s blocks.
        request(url, queryPriorC.replace('<PLACEHOLDER>', blockPrior7d)).catch(
          (e) => {
            console.error(`${chainString}: no 7d prior data, using the last 7 days of poolDayDatas: ${e.message}`);
            return { pools: null };
          }
        ),
      ]);
      dataNow = dataNow.pools;
      dataPrior =
        dataPrior.pools ??
        (await priorFromDayData(url, dataNow, timestampForBlocks, 1));
      dataPrior7d =
        dataPrior7d.pools ??
        (await priorFromDayData(url, dataNow, timestampForBlocks, 7).catch(
          (e) => {
            console.error(`${chainString}: no 7d poolDayDatas, skipping apyBase7d: ${e.message}`);
            return null;
          }
        ));
    }

    const blacklistedTokens = BLACKLISTED_TOKENS[chainString] ?? [];
    dataNow = dataNow.filter(
      (p) =>
        !blacklistedTokens.includes(p.token0.id.toLowerCase()) &&
        !blacklistedTokens.includes(p.token1.id.toLowerCase())
    );

    const balanceCalls = dataNow.flatMap((pool) => [
      { target: pool.token0.id, params: pool.id },
      { target: pool.token1.id, params: pool.id },
    ]);

    const tokenBalances = await sdk.api.abi.multiCall({
      abi: 'erc20:balanceOf',
      calls: balanceCalls,
      chain: chainString,
      permitFailure: true,
    });

    const balancesByPool = tokenBalances.output.reduce(
      (acc, { input, output }) => {
        const poolId = input.params[0];
        if (!acc[poolId]) acc[poolId] = {};
        acc[poolId][input.target.toLowerCase()] = output ?? '0';
        return acc;
      },
      {}
    );

    dataNow = dataNow.map((pool) => {
      const poolBalances = balancesByPool[pool.id] || {};
      const reserve0Raw = poolBalances[pool.token0.id.toLowerCase()];
      const reserve1Raw = poolBalances[pool.token1.id.toLowerCase()];

      const reserve0 = reserve0Raw
        ? Number(reserve0Raw) / 10 ** Number(pool.token0.decimals)
        : Number(pool.totalValueLockedToken0);
      const reserve1 = reserve1Raw
        ? Number(reserve1Raw) / 10 ** Number(pool.token1.decimals)
        : Number(pool.totalValueLockedToken1);

      return {
        ...pool,
        reserve0,
        reserve1,
      };
    });

    // calculate tvl
    dataNow = await utils.tvl(dataNow, chainString);

    // to reduce the nb of subgraph calls for tick range, we apply the lb db filter in here
    dataNow = dataNow.filter(
      (p) => p.totalValueLockedUSD >= utils.MIN_TVL_USD
    );

    // the subgraph's feeProtocol lags SetFeeProtocol (opbnb's still has the old 32-34%
    // while slot0 reads 12% since 2026-11-12), so read it on-chain
    const { output: slot0s } = await sdk.api.abi.multiCall({
      abi: 'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint32 feeProtocol, bool unlocked)',
      calls: dataNow.map((p) => ({ target: p.id })),
      chain: chainString,
    });
    dataNow = dataNow.map((p, i) => ({
      ...p,
      feeProtocol: slot0s[i].output.feeProtocol,
    }));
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
    dataNow = dataNow.map((el) =>
      utils.apy(el, dataPrior, dataPrior7d || [], version)
    );
    // lps only get the fee minus the protocol's cut, same as the 7d estimate below
    dataNow = dataNow.map((p) => ({
      ...p,
      apy1d: p.apy1d * (1 - parseProtocolFees(p.feeProtocol)[0]),
    }));

    const enableV3Apy = true;
    if (enableV3Apy && dataNow.length) {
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
          p.feeProtocol,
          p.liquidity
        );

        const apy7d = ((estimatedFee * 52) / investmentAmount) * 100;

        return { ...p, estimatedFee, apy7d };
      });
    }

    return dataNow.map((p) => {
      const poolMeta = `${p.feeTier / 1e4}%`;
      const underlyingTokens = [p.token0.id, p.token1.id];
      const token0 = underlyingTokens === undefined ? '' : underlyingTokens[0];
      const token1 = underlyingTokens === undefined ? '' : underlyingTokens[1];

      const chainId = chainIds[chainString].id;

      const feeTier = Number(poolMeta.replace('%', '')) * 10000;
      const url = `https://pancakeswap.finance/add/${token0}/${token1}/${feeTier}?chainId=${chainId}`;

      return {
        pool: p.id,
        chain: utils.formatChain(chainString),
        project: 'pancakeswap-amm-v3',
        poolMeta: poolMeta,
        symbol: p.symbol,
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
    if (e.message.includes('Stale subgraph')) return [];
    else throw e;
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

  let cakeAPRsByChain = {};
  const data = (
    await Promise.all(
      Object.entries(chains).map(async ([chain, url]) => {
        console.log(chain);
        const fallbackUrl = FALLBACK_SOURCES[chain];
        try {
          // cakeAPRsByChain[utils.formatChain(chain)] = await getCakeAprs(chain);

          const pools = await topLvl(
            chain,
            url,
            query,
            queryPrior,
            'v3',
            timestamp,
            stablecoins
          );
          if (pools.length || !fallbackUrl) return pools;
          console.log(`${chain}: primary source returned no pools`);
        } catch (err) {
          console.log(err);
          if (!fallbackUrl) return [];
        }

        try {
          console.log(`${chain}: falling back to ${fallbackUrl}`);
          return await topLvl(
            chain,
            fallbackUrl,
            query,
            queryPrior,
            'v3',
            timestamp,
            stablecoins
          );
        } catch (err) {
          console.log(err);
          return [];
        }
      })
    )
  ).flat();

  const pools = data
    .filter((p) => utils.keepFinite(p))
    .map((p) => {
      if (
        cakeAPRsByChain[p.chain] &&
        cakeAPRsByChain[p.chain] &&
        cakeAPRsByChain[p.chain][p.pool]
      ) {
        return {
          ...p,
          apyReward: cakeAPRsByChain[p.chain][p.pool],
          rewardTokens: [
            cakeByFormatChain[p.chain] ??
              '0x152649eA73beAb28c5b49B26eb48f7EAD6d4c898',
          ],
        };
      }
      return p;
    });

  return addMerklRewardApy(pools, 'pancake-swap');
};

module.exports = {
  protocolId: '2769',
  timetravel: false,
  apy: main,
};
