const sdk = require('@defillama/sdk');
const utils = require('../utils');

const PROJECT = 'fluxion-network';
const CHAIN = 'mantle';
const SDK_CHAIN = 'mantle';
const CHAIN_ID = 5000;
const PROTOCOL = 'v3';
const API_URL = 'https://fluxion-graph-cache-service-production.up.railway.app';
const MIN_TVL_USD = 10000;

async function getApi(path, params) {
  const query = new URLSearchParams(params).toString();
  return utils.getData(
    query ? `${API_URL}${path}?${query}` : `${API_URL}${path}`
  );
}

async function fetchAllPools() {
  const allPools = [];
  let cursor;
  let snapshot;
  let total;

  do {
    const params = {
      chainId: CHAIN_ID,
      protocol: PROTOCOL,
      search: '',
      sortBy: 'address',
      order: 'asc',
      limit: 500,
    };
    if (cursor) params.cursor = cursor;

    const { data, meta } = await getApi('/api/pools', params);
    if (snapshot && meta.snapshot !== snapshot) {
      throw new Error(
        'fluxion-network: pool catalog snapshot changed during pagination'
      );
    }
    snapshot = meta.snapshot;
    total = meta.total;
    allPools.push(...data);
    cursor = meta.nextCursor;
  } while (cursor);

  if (allPools.length !== total) {
    throw new Error(
      `fluxion-network: expected ${total} pools, received ${allPools.length}`
    );
  }
  return allPools;
}

async function fetchPoolHistory(pool, today) {
  const { data } = await getApi(
    `/api/pools/${pool.address.toLowerCase()}/daily`,
    {
      chainId: CHAIN_ID,
      protocol: PROTOCOL,
      from: today - 7 * 86400,
      to: today,
    }
  );
  return Array.isArray(data) ? data : [];
}

// with the fee switch on, the pool sends 1/feeProtocol of each swap fee to the
// protocol, so lps only earn the rest. token0's cut is the low nibble, token1's
// the high one; take the larger, as uniswap-v3 does. a pool whose slot0 read
// fails gets null, so it is dropped rather than shown at the gross fee
const getLpFeeShares = async (poolIds) => {
  const { output } = await sdk.api.abi.multiCall({
    abi: 'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
    calls: poolIds.map((target) => ({ target })),
    chain: SDK_CHAIN,
    permitFailure: true,
  });
  const share = (n) => (n ? 1 / n : 0);
  return output.map(({ output: slot0 }) => {
    if (!slot0) return null;
    const feeProtocol = Number(slot0.feeProtocol);
    return 1 - Math.max(share(feeProtocol & 0xf), share(feeProtocol >> 4));
  });
};

async function apy() {
  const today = Math.floor(Date.now() / 1000 / 86400) * 86400;
  const pools = (await fetchAllPools()).filter((pool) => {
    const tvlUsd = Number(pool.tvlUsd);
    return Number.isFinite(tvlUsd) && tvlUsd >= MIN_TVL_USD;
  });
  const histories = await Promise.allSettled(
    pools.map((pool) => fetchPoolHistory(pool, today))
  );

  let formatted = [];
  pools.forEach((pool, i) => {
    const history = histories[i];
    if (history.status === 'rejected') {
      console.log(
        `${PROJECT}: daily history failed for ${pool.address}`,
        history.reason?.message ?? history.reason
      );
      return;
    }

    const dayData = history.value.filter(
      (d) =>
        Number(d.timestamp) < today && Number(d.timestamp) >= today - 7 * 86400
    );
    const volumeUsd1d =
      Number(
        dayData.find((d) => Number(d.timestamp) === today - 86400)?.volumeUsd
      ) || 0;
    const volumeUsd7d = dayData.reduce(
      (sum, d) => sum + (Number(d.volumeUsd) || 0),
      0
    );

    const tvlUsd = Number(pool.tvlUsd);
    const feeRate = Number(pool.feeTier) / 1e6;
    const apyBase =
      tvlUsd > 0 ? ((volumeUsd1d * feeRate * 365) / tvlUsd) * 100 : 0;
    const apyBase7d = ((volumeUsd7d * feeRate * 52) / tvlUsd) * 100;

    formatted.push({
      pool: pool.address.toLowerCase(),
      chain: utils.formatChain(CHAIN),
      project: PROJECT,
      symbol: `${pool.token0.symbol}-${pool.token1.symbol}`,
      tvlUsd,
      apyBase,
      apyBase7d,
      underlyingTokens: [
        pool.token0.address.toLowerCase(),
        pool.token1.address.toLowerCase(),
      ],
      poolMeta: `${Number(pool.feeTier) / 10000}%`,
      url: `https://app.fluxion.network/pool/${pool.address}`,
      volumeUsd1d,
      volumeUsd7d,
    });
  });

  const lpFeeShares = await getLpFeeShares(formatted.map((p) => p.pool));
  formatted = formatted
    .map((p, i) =>
      lpFeeShares[i] === null
        ? null
        : {
            ...p,
            apyBase: p.apyBase * lpFeeShares[i],
            apyBase7d: p.apyBase7d * lpFeeShares[i],
          }
    )
    .filter(Boolean);

  return formatted.filter((p) => utils.keepFinite(p));
}

module.exports = {
  protocolId: '7212',
  timetravel: false,
  apy,
  url: 'https://app.fluxion.network',
};
