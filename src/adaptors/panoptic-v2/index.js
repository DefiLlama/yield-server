const { chains, dayWidth } = require('./catalog');
const { collateralYields } = require('./collateral');
const { candleBuckets, expectedApr, latestIv } = require('./model');
const { underlyingBalances, poolTvlUsd } = require('./tvl');

const appUrl = 'https://app.panoptic.xyz';
const subgraphBase =
  'https://api.goldsky.com/api/public/project_cl9gc21q105380hxuh8ks53k3/subgraphs';

const MARKETS_QUERY = `query Markets($engines: [String!]!, $cursor: ID!) {
  panopticPools(first: 100, orderBy: id, orderDirection: asc, where: {riskEngine_in: $engines, id_gt: $cursor}) {
    id
    panopticVersion
    collateral0 { id token { id symbol decimals } }
    collateral1 { id token { id symbol decimals } }
    underlyingPool {
      id isV4Pool feeTier
      token0 { id symbol decimals }
      token1 { id symbol decimals }
    }
  }
}`;

const CANDLES_QUERY = `query Candles($ids: [String!]!, $firstBucket: BigInt!, $lastBucket: BigInt!, $limit: Int!) {
  candles(
    where: {poolId_in: $ids, timeframe: "1d", bucketIndex_gte: $firstBucket, bucketIndex_lte: $lastBucket}
    orderBy: "poolId"
    limit: $limit
  ) {
    items { poolId bucketStart close liquidity volumeToken1 }
  }
}`;

async function request(url, options) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok)
    throw new Error(`${new URL(url).hostname}: HTTP ${response.status}`);
  return response.json();
}

async function query(url, document, variables) {
  const { data, errors } = await request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: document, variables }),
  });
  if (errors?.length || !data)
    throw new Error(
      `${new URL(url).hostname}: ${errors?.[0]?.message ?? 'missing data'}`
    );
  return data;
}

async function discover(config) {
  const url = `${subgraphBase}/panoptic-subgraph-${config.subgraph}/gn`;
  let cursor = '';
  const markets = [];
  while (true) {
    const { panopticPools } = await query(url, MARKETS_QUERY, {
      engines: config.engines,
      cursor,
    });
    markets.push(
      ...panopticPools.filter(
        (market) =>
          Number(market.panopticVersion) >= 2 &&
          !config.excluded?.has(market.id)
      )
    );
    if (panopticPools.length < 100) return markets;
    const next = panopticPools.at(-1).id;
    if (next === cursor)
      throw new Error(`${config.slug}: market pagination stalled`);
    cursor = next;
  }
}

async function candleSeries(config, ids, snapshotBucket) {
  const firstBucket = String(snapshotBucket - (candleBuckets - 1));
  const lastBucket = String(snapshotBucket);
  const series = new Map();
  const pageSize = Math.floor(1000 / candleBuckets);
  for (let start = 0; start < ids.length; start += pageSize) {
    const page = ids.slice(start, start + pageSize);
    const { candles } = await query(
      `https://${config.indexer}.up.railway.app`,
      CANDLES_QUERY,
      {
        ids: page,
        firstBucket,
        lastBucket,
        limit: page.length * candleBuckets,
      }
    );
    for (const candle of candles.items) {
      const existing = series.get(candle.poolId) ?? [];
      existing.push(candle);
      series.set(candle.poolId, existing);
    }
  }
  return series;
}

async function coinPrices(slug, tokens) {
  const priceKeys = [...new Set(tokens.map((token) => `${slug}:${token}`))];
  const prices = {};
  for (let start = 0; start < priceKeys.length; start += 50) {
    const { coins } = await request(
      `https://coins.llama.fi/prices/current/${priceKeys
        .slice(start, start + 50)
        .join(',')}`
    );
    Object.assign(prices, coins);
  }
  return prices;
}

async function chainYields(config, snapshotBucket) {
  const markets = await discover(config);
  const prices = coinPrices(
    config.slug,
    markets.flatMap(({ underlyingPool, collateral0, collateral1 }) => [
      underlyingPool.token0.id,
      underlyingPool.token1.id,
      collateral0.token.id,
      collateral1.token.id,
    ])
  );
  const [calls, deposits] = await Promise.allSettled([
    coveredCallYields(config, markets, snapshotBucket, prices),
    prices.then((quotes) =>
      collateralYields(config, markets, quotes, marketUrl)
    ),
  ]);
  return { 'covered-call': calls, 'collateral-tracker': deposits };
}

function marketUrl(config, market) {
  return `${appUrl}/markets/${config.route ?? config.slug}/${market.id}`;
}

async function coveredCallYields(
  config,
  markets,
  snapshotBucket,
  priceRequest
) {
  const ids = [
    ...new Set(markets.map(({ underlyingPool }) => underlyingPool.id)),
  ];
  const candles = await candleSeries(config, ids, snapshotBucket);
  const quotes = markets.map((market) => {
    const pool = market.underlyingPool;
    const iv = latestIv(
      candles.get(pool.id) ?? [],
      [Number(pool.token0.decimals), Number(pool.token1.decimals)],
      Number(pool.feeTier)
    );
    return { market, apyBase: expectedApr(iv, dayWidth(config, pool)) };
  });
  const eligible = quotes.filter(({ apyBase }) => apyBase !== undefined);
  const [balances, prices] = await Promise.all([
    underlyingBalances(
      config,
      eligible.map(({ market }) => market)
    ),
    priceRequest,
  ]);
  return quotes.map(({ market, apyBase }) => {
    const pool = market.underlyingPool;
    const poolKey = `${market.id}-${config.slug}`;
    if (apyBase === undefined)
      return {
        pool: poolKey,
        skipped:
          Number(pool.feeTier) >= 0x800000
            ? 'dynamic-fee pool has no /markets forecast'
            : 'missing covered-call forecast',
      };
    const tvlUsd = poolTvlUsd(config.slug, pool, balances.get(pool.id), prices);
    if (tvlUsd === undefined)
      return {
        pool: poolKey,
        skipped: 'missing underlying Uniswap TVL',
      };
    return {
      pool: poolKey,
      project: 'panoptic-v2',
      chain: config.name,
      symbol: `${pool.token0.symbol}-${pool.token1.symbol}`,
      poolMeta: 'Covered Call · 24h expected APR · Underlying pool TVL',
      token: null,
      underlyingTokens: [pool.token0.id, pool.token1.id],
      tvlUsd,
      apyBase,
      url: marketUrl(config, market),
    };
  });
}

function publishableRows({ chain, scope, result }) {
  if (result.status === 'rejected') {
    console.warn(
      JSON.stringify({
        project: 'panoptic-v2',
        event: 'refresh_failed',
        chain,
        scope,
        error: result.reason?.name ?? 'Error',
      })
    );
    return [];
  }

  const rows = [];
  const omittedPools = [];
  for (const row of result.value) {
    if (row.skipped) omittedPools.push({ pool: row.pool, reason: row.skipped });
    else rows.push(row);
  }
  if (omittedPools.length) {
    console.warn(
      JSON.stringify({
        project: 'panoptic-v2',
        event: 'pools_omitted',
        chain,
        scope,
        pools: omittedPools,
      })
    );
  }
  return rows;
}

async function apy() {
  const snapshotBucket = Math.floor(Date.now() / 86_400_000);
  const results = await Promise.allSettled(
    chains.map((config) => chainYields(config, snapshotBucket))
  );
  const refreshes = results.flatMap((result, index) => {
    const chain = chains[index].name;
    const scopes =
      result.status === 'fulfilled'
        ? Object.entries(result.value)
        : [['market-discovery', result]];
    return scopes.map(([scope, outcome]) => ({
      chain,
      scope,
      result: outcome,
    }));
  });
  const rows = refreshes.flatMap(publishableRows);
  if (
    !rows.length &&
    refreshes.some(({ result }) => result.status === 'rejected')
  )
    throw new Error('Panoptic V2 refresh failed without any usable yield rows');
  return rows;
}

module.exports = {
  protocolId: '8039',
  timetravel: false,
  apy,
  url: `${appUrl}/markets`,
};
