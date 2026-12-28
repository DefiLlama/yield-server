const { request, gql } = require('graphql-request');
const sdk = require('@defillama/sdk');
const utils = require('../utils');
const { addMerklRewardApy } = require('../merkl/merkl-additional-reward');

const PROJECT = 'hyperswap-v3';
const CHAIN = 'hyperevm';
const SDK_CHAIN = 'hyperliquid';
const MIN_TVL_USD = 10000;
const SUBGRAPH_URL =
  'https://api.subgraph.ormilabs.com/api/public/33c67399-d625-4929-b239-5709cd66e422/subgraphs/hyperswap-v3/v0.1.2/gn';

const poolsQuery = gql`
  query getPools(
    $first: Int!
    $skip: Int!
    $minTvl: BigDecimal!
    $dateFrom: Int!
    $dateTo: Int!
  ) {
    pools(
      first: $first
      skip: $skip
      orderBy: totalValueLockedUSD
      orderDirection: desc
      where: { totalValueLockedUSD_gt: $minTvl }
    ) {
      id
      token0 { id symbol decimals }
      token1 { id symbol decimals }
      feeTier
      totalValueLockedUSD
      poolDayData(
        first: 9
        orderBy: date
        orderDirection: desc
        where: { date_gte: $dateFrom, date_lte: $dateTo }
      ) {
        date
        volumeUSD
        feesUSD
        tvlUSD
      }
    }
  }
`;

async function fetchAllPools(dateFrom, dateTo) {
  const all = [];
  const first = 1000;
  let skip = 0;
  while (true) {
    const { pools } = await request(SUBGRAPH_URL, poolsQuery, {
      first,
      skip,
      minTvl: String(MIN_TVL_USD),
      dateFrom,
      dateTo,
    });
    if (!pools?.length) break;
    all.push(...pools);
    if (pools.length < first) break;
    skip += first;
  }
  return all;
}

// with the fee switch on, the pool sends 1/feeProtocol of each swap fee to the
// protocol, so lps only earn the rest. token0's cut is the low nibble, token1's
// the high one; take the larger, as uniswap-v3 does. a pool whose slot0 read
// fails gets null, so it is dropped rather than shown at the gross fee
const getLpFeeShares = async (poolIds, block) => {
  const { output } = await sdk.api.abi.multiCall({
    abi: 'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
    calls: poolIds.map((target) => ({ target })),
    chain: SDK_CHAIN,
    block,
    permitFailure: true,
  });
  const share = (n) => (n ? 1 / n : 0);
  return output.map(({ output: slot0 }) => {
    if (!slot0) return null;
    const feeProtocol = Number(slot0.feeProtocol);
    return 1 - Math.max(share(feeProtocol & 0xf), share(feeProtocol >> 4));
  });
};

const dayStart = (timestamp) => {
  const seconds = timestamp != null ? Number(timestamp) : Date.now() / 1000;
  return Math.floor(seconds / 86400) * 86400;
};

async function apy(timestamp = null) {
  const isHistorical = timestamp != null;
  const today = dayStart(timestamp);
  const block = isHistorical
    ? (await utils.getBlocksByTime([today], SDK_CHAIN))[0]
    : undefined;
  const pools = await fetchAllPools(today - 8 * 86400, today);

  let formatted = pools
    .map((p) => {
      const days = p.poolDayData || [];
      const byDate = new Map();
      for (const d of days) {
        const date = Number(d.date);
        if (Number.isFinite(date)) byDate.set(date, d);
      }

      // The newest bucket is the current UTC day so far. A historical run uses the
      // requested day's bucket for TVL and only includes pools that existed then.
      const tvlDay = isHistorical ? byDate.get(today) : days[0];
      const tvlUsd = isHistorical
        ? Number(tvlDay?.tvlUSD)
        : Number(tvlDay?.tvlUSD) || Number(p.totalValueLockedUSD);
      if (!Number.isFinite(tvlUsd) || tvlUsd < MIN_TVL_USD) return null;

      // the newest poolDayData bucket is the current UTC day so far, so
      // annualizing it reads near zero after midnight: use the last 7
      // completed days instead. A missing day had no swaps, so it counts as 0
      const completedDays = Array.from({ length: 7 }, (_, i) => {
        const d = byDate.get(today - 86400 * (isHistorical ? i : i + 1));
        return {
          fees: Number(d?.feesUSD) || 0,
          volume: Number(d?.volumeUSD) || 0,
        };
      });

      const apyBase = (completedDays[0].fees * 365) / tvlUsd * 100;
      const fees7d = completedDays.reduce((s, d) => s + d.fees, 0);
      const volume7d = completedDays.reduce((s, d) => s + d.volume, 0);
      const apyBase7d = ((fees7d / 7) * 365) / tvlUsd * 100;

      const feePercent = Number(p.feeTier) / 10000;
      const token0 = p.token0.id;
      const token1 = p.token1.id;

      return {
        pool: p.id,
        chain: utils.formatChain(CHAIN),
        project: PROJECT,
        symbol: `${p.token0.symbol}-${p.token1.symbol}`,
        tvlUsd,
        apyBase,
        apyBase7d,
        underlyingTokens: [token0, token1],
        poolMeta: `${feePercent}%`,
        url: `https://app.hyperswap.exchange/liquidity/add/v3?tokenA=${token0}&tokenB=${token1}&fee=${p.feeTier}`,
        volumeUsd1d: completedDays[0].volume,
        volumeUsd7d: volume7d,
      };
    })
    .filter(Boolean);

  // the subgraph's feesUSD is volume x fee tier, before the protocol cut
  const lpFeeShares = await getLpFeeShares(
    formatted.map((p) => p.pool),
    block
  );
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

  // Merkl rewards are current-only, so historical runs only return the base APY.
  const withRewards = isHistorical
    ? formatted
    : await addMerklRewardApy(formatted, 'hyperswap');
  return withRewards.filter((p) => utils.keepFinite(p));
}

module.exports = {
  protocolId: '5837',
  timetravel: true,
  apy,
  url: 'https://app.hyperswap.exchange',
};
