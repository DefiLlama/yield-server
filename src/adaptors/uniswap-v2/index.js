const sdk = require('@defillama/sdk');
const { request, gql } = require('graphql-request');

const utils = require('../utils');
const { addMerklRewardApy } = require('../merkl/merkl-additional-reward');

const chains = {
  ethereum: sdk.graph.modifyEndpoint(
    'FEtpnfQ1aqF8um2YktEkfzFD11ZKrfurvBLPeQzv9JB1'
  ),
  base: sdk.graph.modifyEndpoint(
    '4jGhpKjW4prWoyt5Bwk1ZHUwdEmNWveJcjEyjoTZWCY9'
  ),
};

const factories = {
  ethereum: '0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f',
  base: '0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6',
};

// /yields hides pools under $10k TVL; page down to half of that so the
// trackedReserveETH ordering cannot cut a displayed pool off at a page boundary
const MIN_TVL_USD = 10_000;
const PAGE_SIZE = 1000;
const MAX_PAGES = 20;
const PRIOR_ID_BATCH = 1000;

// real ethereum uniswap-v2 pairs, but yield-server's pool-ownership map still
// assigns these pool keys to uniswap-v3 from stale 2022 config rows, so
// emitting them would collide with that project's config_id
const POOL_KEYS_OWNED_BY_OTHER_PROJECT = new Set([
  '0x3ab1e247afecef38619dbeb4905b8c340fb8648d',
  '0x01e6dd22de77b0742f77d428a484d23fd2694536',
]);

const query = gql`
  query Pairs($skip: Int!, $block: Int!) {
    pairs(first: ${PAGE_SIZE}, skip: $skip, orderBy: trackedReserveETH, orderDirection: desc, block: {number: $block}) {
      id
      reserve0
      reserve1
      reserveUSD
      volumeUSD
      token0 {
        symbol
        id
      }
      token1 {
        symbol
        id
      }
    }
  }
`;

const queryPriorById = gql`
  query PairsPriorById($ids: [ID!]!, $block: Int!) {
    pairs(first: ${PRIOR_ID_BATCH}, where: { id_in: $ids }, block: {number: $block}) {
      id
      volumeUSD
    }
  }
`;

const TRANSIENT_GATEWAY_ERROR =
  /bad indexers|expected value at line 1|indexer not available/i;

const requestWithRetry = async (
  url,
  query,
  variables,
  retries = 3,
  delayMs = 1000
) => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await request(url, query, variables);
    } catch (e) {
      if (attempt === retries || !TRANSIENT_GATEWAY_ERROR.test(e.message))
        throw e;
      await new Promise((resolve) => setTimeout(resolve, delayMs * 2 ** attempt));
    }
  }
};

const fetchPairsPage = async (url, block, skip) => {
  const { pairs } = await requestWithRetry(url, query, { block, skip });
  return pairs;
};

// the subgraph orders pairs by trackedReserveETH, which can differ from the
// DefiLlama-priced TVL of a boundary pair when one side is unpriced; keep
// paging while either valuation is above half the display floor
const fetchCurrentPairs = async (url, chainString, block) => {
  const pairs = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const rows = await fetchPairsPage(url, block, page * PAGE_SIZE);
    pairs.push(
      ...rows.filter((row) => !POOL_KEYS_OWNED_BY_OTHER_PROJECT.has(row.id))
    );
    if (rows.length < PAGE_SIZE) break;

    const lastRow = rows[rows.length - 1];
    const [{ totalValueLockedUSD }] = await utils.tvl([lastRow], chainString);
    const lastReserveUsd = Number(lastRow.reserveUSD ?? 0);
    if (
      !(totalValueLockedUSD >= MIN_TVL_USD / 2) &&
      !(lastReserveUsd >= MIN_TVL_USD / 2)
    )
      break;
  }
  return pairs;
};

const fetchPriorVolumes = async (url, block, ids) => {
  const pairs = [];
  for (let index = 0; index < ids.length; index += PRIOR_ID_BATCH) {
    const batch = ids.slice(index, index + PRIOR_ID_BATCH);
    const response = await requestWithRetry(url, queryPriorById, {
      ids: batch,
      block,
    });
    pairs.push(...response.pairs);
  }
  return pairs;
};

const topLvl = async (chainString, url, version, timestamp) => {
  const timestampForBlocks =
    timestamp != null ? Number(timestamp) : Math.floor(Date.now() / 1000);
  const [[block, blockPrior], [blockPrior7d]] = await Promise.all([
    utils.getBlocks(chainString, timestamp, [url]),
    utils.getBlocksByTime([timestampForBlocks - 604800], chainString),
  ]);

  // pull data
  let dataNow = await fetchCurrentPairs(url, chainString, block);
  const poolIds = dataNow.map((p) => p.id);
  const [dataPrior, dataPrior7d] = await Promise.all([
    fetchPriorVolumes(url, blockPrior, poolIds),
    fetchPriorVolumes(url, blockPrior7d, poolIds),
  ]);

  // calculate tvl
  dataNow = await utils.tvl(dataNow, chainString);
  // calculate apy
  dataNow = dataNow.map((el) => utils.apy(el, dataPrior, dataPrior7d, version));

  // with feeTo set, pairs mint 1/6 of the fee growth to the protocol, so lps earn 0.25%
  const { output: feeTo } = await sdk.api.abi.call({
    target: factories[chainString],
    abi: 'function feeTo() view returns (address)',
    chain: chainString,
  });
  const lpFeeShare = /^0x0{40}$/i.test(feeTo) ? 1 : 5 / 6;
  dataNow = dataNow.map((p) => ({
    ...p,
    apy1d: p.apy1d * lpFeeShare,
    apy7d: p.apy7d * lpFeeShare,
  }));

  return dataNow.map((p) => {
    const symbol = `${p.token0.symbol}-${p.token1.symbol}`;
    const underlyingTokens = [p.token0.id, p.token1.id];
    const token0 = underlyingTokens === undefined ? '' : underlyingTokens[0];
    const token1 = underlyingTokens === undefined ? '' : underlyingTokens[1];
    const chain = chainString === 'ethereum' ? 'mainnet' : chainString;
    const url = `https://app.uniswap.org/positions/create/v2?currencyA=${token0}&currencyB=${token1}&chain=${chain}`;

    return {
      pool: p.id,
      chain: utils.formatChain(chainString),
      project: 'uniswap-v2',
      symbol,
      tvlUsd: p.totalValueLockedUSD,
      apyBase: p.apy1d,
      apyBase7d: p.apy7d,
      underlyingTokens,
      url,
      volumeUsd1d: p.volumeUSD1d,
      volumeUsd7d: p.volumeUSD7d,
    };
  });
};

const main = async (timestamp = null) => {
  let data = (
    await Promise.all(
      Object.entries(chains).map(async ([chain, url]) => {
        try {
          console.log(`Fetching data for ${chain}...`);
          return await topLvl(chain, url, 'v2', timestamp);
        } catch (err) {
          console.log(chain, err);
          return [];
        }
      })
    )
  ).flat();

  const pools = await addMerklRewardApy(
    data.filter((p) => utils.keepFinite(p)),
    'uniswap'
  );

  return pools;
};

module.exports = {
  protocolId: '2197',
  timetravel: false,
  apy: main,
};
