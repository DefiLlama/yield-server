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
  query getPools($first: Int!, $skip: Int!, $minTvl: BigDecimal!) {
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
      poolDayData(first: 9, orderBy: date, orderDirection: desc) {
        date
        volumeUSD
        feesUSD
        tvlUSD
      }
    }
  }
`;

async function fetchAllPools() {
  const all = [];
  const first = 1000;
  let skip = 0;
  while (true) {
    const { pools } = await request(SUBGRAPH_URL, poolsQuery, {
      first,
      skip,
      minTvl: String(MIN_TVL_USD),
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

const dayStart = () => Math.floor(Date.now() / 1000 / 86400) * 86400;

// the subgraph's totalValueLockedToken0/1 drift from what the pools hold:
// WHYPE-USDT0 (0x56abfa) holds 38.7k USDT0 vs the subgraph's 227.6k, and
// WHYPE-UBTC (0x3a36b0) 4.7k WHYPE vs 11.1k. value the pool's token balances
// at coins.llama.fi prices instead. an unpriced side counts as 0, as in the
// tvl adapters; only a failed read keeps the subgraph tvl
const getOnchainTvls = async (pools) => {
  const tokens = (p) => [p.token0, p.token1];
  const { output } = await sdk.api.abi.multiCall({
    abi: 'erc20:balanceOf',
    calls: pools.flatMap((p) =>
      tokens(p).map((t) => ({ target: t.id, params: [p.id] }))
    ),
    chain: SDK_CHAIN,
    permitFailure: true,
  });
  const prices = await utils.getPriceApiCoins([
    ...new Set(
      pools.flatMap((p) => tokens(p).map((t) => `${SDK_CHAIN}:${t.id}`))
    ),
  ]);
  return pools.map((p, i) => {
    const values = tokens(p).map((t, j) => {
      const balance = output[2 * i + j].output;
      if (balance == null) return NaN;
      const price = prices[`${SDK_CHAIN}:${t.id}`]?.price;
      if (!(price > 0)) return 0;
      return (Number(balance) / 10 ** Number(t.decimals)) * price;
    });
    const tvl = values[0] + values[1];
    return Number.isFinite(tvl) ? tvl : null;
  });
};

async function apy() {
  const today = dayStart();
  const pools = await fetchAllPools();
  // an rpc or coins failure rejects the whole batch: fall back to the
  // subgraph tvl for every pool instead of dropping the run
  const onchainTvls = await getOnchainTvls(pools).catch((e) => {
    console.log(`${PROJECT}: on-chain tvl failed, using subgraph`, e.message);
    return pools.map(() => null);
  });

  let formatted = pools
    .map((p, i) => {
      const days = p.poolDayData || [];
      const tvlUsd =
        onchainTvls[i] ??
        (Number(days[0]?.tvlUSD) || Number(p.totalValueLockedUSD));
      if (!Number.isFinite(tvlUsd) || tvlUsd < MIN_TVL_USD) return null;

      // the newest poolDayData bucket is the current UTC day so far, so
      // annualizing it reads near zero after midnight: use the last 7
      // completed days instead. A missing day had no swaps, so it counts as 0
      const byDate = new Map();
      for (const d of days) {
        const date = Number(d.date);
        if (Number.isFinite(date) && date < today) byDate.set(date, d);
      }
      const completedDays = Array.from({ length: 7 }, (_, i) => {
        const d = byDate.get(today - 86400 * (i + 1));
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

  const withRewards = await addMerklRewardApy(formatted, 'hyperswap');
  return withRewards.filter((p) => utils.keepFinite(p));
}

module.exports = {
  protocolId: '5837',
  timetravel: false,
  apy,
  url: 'https://app.hyperswap.exchange',
};
