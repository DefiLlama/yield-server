const { RateLimiter } = require('limiter');
const { getData, keepFinite } = require('../utils');

const API = 'https://api.coffer.so/api';
const BUCKET = 10 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;

async function getPools() {
  const pools = new Map();
  for (let offset = 0; ; ) {
    const { data, hasMore } = await getData(
      `${API}/pools?limit=100&offset=${offset}`
    );
    if (!Array.isArray(data) || (hasMore && !data.length))
      throw new Error('Invalid Coffer pool page');
    for (const pool of data) pools.set(pool.poolAddress, pool);
    if (!hasMore) return [...pools.values()];
    offset += data.length;
  }
}

function poolFields(pool) {
  // The pool account is the existing yield-server key. The transferable
  // receipt token is a different Solana account, the BPT mint.
  const tokens = pool.tokens;
  return {
    pool: pool.poolAddress,
    chain: 'Solana',
    project: 'coffer',
    symbol: tokens.map((t) => t.ticker || '?').join('-'),
    token: pool.bptMint,
    underlyingTokens: tokens.map((t) => t.mintAddress),
    poolMeta: pool.poolName,
    url: `https://app.coffer.so/pool/${pool.poolAddress}`,
  };
}

async function livePools(pools) {
  const yields = await getData(`${API}/defillama/yields`);
  const byAddress = new Map(yields.pools.map((row) => [row.pool, row]));
  // The indexer freezes the last TVL and APY while a pool is disabled.
  return pools
    .filter(
      (p) => p.poolEnabled && Number(p.bptTotalSupply) > 0 && p.tvlUsd > 0
    )
    .map((pool) => {
      const row = byAddress.get(pool.poolAddress);
      return {
        ...poolFields(pool),
        // The indexer values actual reserves plus the v6.1 LP surge bucket.
        // Virtual reserves, protocol fees and creator fees are excluded.
        tvlUsd: pool.tvlUsd,
        apyBase: pool.apy24h,
        apyBase7d: pool.apy7d,
        volumeUsd1d: pool.volume24h,
        ...(row && { volumeUsd7d: row.volumeUsd7d }),
      };
    })
    .filter(keepFinite);
}

function feeApy(fees, tvl, days) {
  // Same daily compounding, dust floor and cap as Coffer's live fee APY.
  if (tvl < 10) return 0;
  return Math.min(1e6, 100 * Math.expm1(365 * Math.log1p(fees / tvl / days)));
}

async function historicalPools(pools, timestamp) {
  const end = Number(timestamp) * 1000;
  if (!Number.isFinite(end) || end <= 0 || end > Date.now())
    throw new Error('Expected a historical Unix timestamp in seconds');

  // The archive labels observations at 10-minute intervals without a Solana slot.
  if (end % BUCKET !== 0) return [];
  const window = Date.now() - end < 22 * DAY ? '30d' : 'all';
  // Coffer's public indexer permits 100 requests per minute.
  const limiter = new RateLimiter({ tokensPerInterval: 1, interval: 650 });
  async function points(metric, address) {
    await limiter.removeTokens(1);
    const data = await getData(
      `${API}/stats/${metric}?pool=${address}&window=${window}`
    );
    return data.points;
  }

  // Global rollups exist even in quiet buckets. Missing rollups make a
  // trailing fee/volume window incomplete, so do not report that window.
  const covered = new Set((await points('volume', 'all')).map((p) => p.t));
  function hasCoverage(days) {
    for (let t = end - days * DAY; t < end; t += BUCKET)
      if (!covered.has(t)) return false;
    return true;
  }
  if (!hasCoverage(1)) return [];
  const hasWeek = hasCoverage(7);

  function sum(rows, days) {
    return rows.reduce(
      (acc, p) => (p.t >= end - days * DAY && p.t < end ? acc + p.v : acc),
      0
    );
  }

  const out = [];
  for (const pool of pools) {
    const address = pool.poolAddress;
    // TVL is a sampled level at the indexer's label. A previous bucket can
    // still show funds that were withdrawn before the requested timestamp.
    const tvl = (await points('tvl', address)).find((p) => p.t === end)?.v;
    if (!(tvl > 0) || !Number.isFinite(tvl)) continue;
    const fees = await points('fees_lp', address);
    const volumes = await points('volume', address);
    out.push({
      ...poolFields(pool),
      tvlUsd: tvl,
      apyBase: feeApy(sum(fees, 1), tvl, 1),
      volumeUsd1d: sum(volumes, 1),
      ...(hasWeek && {
        apyBase7d: feeApy(sum(fees, 7), tvl, 7),
        volumeUsd7d: sum(volumes, 7),
      }),
    });
  }
  return out.filter(keepFinite);
}

async function apy(timestamp = null) {
  const pools = await getPools();
  return timestamp === null
    ? livePools(pools)
    : historicalPools(pools, timestamp);
}

module.exports = {
  protocolId: '7798',
  timetravel: true,
  apy,
  url: 'https://coffer.so',
};
