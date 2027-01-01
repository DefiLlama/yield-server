const utils = require('../utils');

const API_URL =
  'https://api-v3.raydium.io/pools/info/list?poolType=all&poolSortField=liquidity&sortType=desc&pageSize=1000&page=';
const MAX_PAGES = 200;
const MIN_TVL_USD = 10_000;
const MAX_PRICE_DIVERGENCE = 2;
const AMM_V4_PROGRAM = '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8';

// raydium's tvl values a mint coins.llama.fi can't price at the pool's own
// price, so a pool holding ~all of a fresh mint's supply against 40k USDC
// reports $33M (XDC-USDC, 2026-11-16). an unpriced side takes the pool's
// price, capped at the priced side, as in uniswap-v4. never above raydium's
const tvlUsd = (pool, prices) => {
  const priceOf = (mint) => {
    const price = prices[`solana:${mint?.address}`]?.price;
    return price > 0 ? price : undefined;
  };
  const priceA = priceOf(pool.mintA);
  const priceB = priceOf(pool.mintB);
  if (priceA === undefined && priceB === undefined) return 0;
  // raydium prices each side at its own mint price, which goes stale on idle
  // pools: USD1-WLFI (7riviMqV, 2026-12-23) holds 40M WLFI at raydium's
  // $0.112 against a $0.0065 market and reports $4.5M for ~$0.27M. past 2x
  // the coins.llama.fi value, take that value instead
  if (priceA !== undefined && priceB !== undefined) {
    const tvl = pool.mintAmountA * priceA + pool.mintAmountB * priceB;
    return pool.tvl > MAX_PRICE_DIVERGENCE * tvl ? tvl : pool.tvl;
  }
  const [priced, unpriced] =
    priceA === undefined
      ? [pool.mintAmountB * priceB, pool.mintAmountA * pool.price * priceB]
      : [pool.mintAmountA * priceA, (pool.mintAmountB / pool.price) * priceA];
  // no usable pool price: the priced side alone
  const tvl = pool.price > 0 ? priced + Math.min(unpriced, priced) : priced;
  return Number.isFinite(tvl) ? Math.min(pool.tvl, tvl) : pool.tvl;
};

// volumeFee is the whole swap fee. clmm and cpmm pools carry the protocol's and
// the fund's cut of it in their config, in millionths. amm v4 pools have no
// config in the api: 12% is raydium's documented default, which covers
// essentially every live one (docs.raydium.io/products/amm-v4/fees)
const lpFeeShare = ({ config, programId }) => {
  if (config) return 1 - (config.protocolFeeRate + config.fundFeeRate) / 1e6;
  return programId === AMM_V4_PROGRAM ? 0.88 : 1;
};

// raydium's own feeApr annualises the whole fee, and takes a week x30, not x52
const feeApy = (pool, volumeFee, periods) =>
  ((100 * volumeFee * periods) / pool.tvl) * lpFeeShare(pool);

const fetchPools = async () => {
  const pools = [];
  const seen = new Set();

  // pools are sorted by tvl desc, stop once a page drops below the tvl floor
  for (let page = 1; page <= MAX_PAGES; page++) {
    const rows = (await utils.getData(`${API_URL}${page}`)).data.data || [];
    if (!rows.length) break;

    for (const pool of rows) {
      if (!(Number(pool.tvl) >= MIN_TVL_USD)) continue;
      // the tvl ordering is live, a pool can show up on two pages
      if (seen.has(pool.id)) continue;
      seen.add(pool.id);
      pools.push(pool);
    }

    if (!(Number(rows[rows.length - 1].tvl) >= MIN_TVL_USD)) break;
  }

  return pools;
};

const apy = async () => {
  const data = await fetchPools();
  const mints = data.flatMap((p) => [p.mintA?.address, p.mintB?.address]);
  const prices = await utils.getPriceApiCoins(
    [...new Set(mints.filter(Boolean))].map((m) => `solana:${m}`)
  );

  return data.map((pool) => {
    const apyReward = pool.day.rewardApr.reduce((v, acc) => v + acc, 0);
    const underlyingTokens = [pool.mintA?.address, pool.mintB?.address].filter(Boolean);
    return {
      pool: pool.id,
      chain: 'Solana',
      project: 'raydium-amm',
      symbol: `${pool.mintA.symbol}-${pool.mintB.symbol}`,
      tvlUsd: tvlUsd(pool, prices),
      apyBase: feeApy(pool, pool.day.volumeFee, 365),
      apyReward,
      rewardTokens:
        apyReward > 0
          ? pool?.rewardDefaultInfos?.map((r) => r.mint?.address)
          : [],
      apyBase7d: feeApy(pool, pool.week.volumeFee, 52),
      volumeUsd1d: pool.day.volume,
      volumeUsd7d: pool.week.volume,
      poolMeta: `${pool.type} - ${pool.feeRate * 100}%`,
      url:
        pool.type.toLowerCase() === 'concentrated'
          ? `https://raydium.io/clmm/create-position/?pool_id=${pool.id}`
          : `https://raydium.io/liquidity/increase/?mode=add&pool_id=${pool.id}`,
      ...(underlyingTokens.length > 0 && { underlyingTokens }),
    };
  });
};

module.exports = {
  protocolId: '214',
  apy,
};
