const sdk = require('@defillama/sdk');
const utils = require('../utils');

const PROJECT = 'raphael-exchange-cl';
const CHAIN = 'robinhood';

const FACTORY = '0x5481864ddd46a2D798Df0925C23B7846e776E5E3';
const VOTER = '0x81024323a84Ae2DCaCee4E1d4087Cc2fb424fb27';
const MERKLE_DISTRIBUTOR = '0xf41C986f13e34667D619D29A7761C112ea3BA262';
const RAPH = '0x325Ed5a3617B1EaAB6ebeEfCc2Af084beEf49ecE';
// Gauges hold the staked position NFTs, so their balances list every staked position
const POSITION_MANAGER = '0xC31Cd857E284B1e0745Ae64D8e8d586e8D47A86A';
const WETH_RAPH_POOL = '0xCC6e395c870E36AEC40ace400c32FD253966415e';

// frxUSD is not priced on Robinhood Chain, so use the price of the same asset on Ethereum
const FRXUSD = '0x00000000D61733e7A393A10A5B48c311AbE8f1E5';
const FRXUSD_ETHEREUM = 'ethereum:0xcacd6fd266af91b8aed52accc382b4e165586e29';

const ZERO = '0x0000000000000000000000000000000000000000';
const DAY = 86400;
const YEAR = 365 * DAY;
// pools below this are not stored by the yield server, so skip their logs
const MIN_TVL_USD = 1000;
const LOG_CONCURRENCY = 4;

const SWAP_EVENT =
  'event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)';
const CAMPAIGN_ABI =
  'function campaign(uint256) view returns ((address creator, address pool, address token, uint256 amount, uint64 start, uint64 end))';

const multiCall = (abi, calls, options = {}) =>
  sdk.api2.abi.multiCall({ abi, calls, chain: CHAIN, ...options });

const getPrices = async (tokens) => {
  const [{ pricesByAddress: prices }, { coins }, pool] = await Promise.all([
    utils.getPrices(tokens, CHAIN),
    utils.getPriceApiData(`/prices/current/${FRXUSD_ETHEREUM}`),
    sdk.api2.abi.call({
      target: WETH_RAPH_POOL,
      abi: 'function metadata() view returns (uint256 dec0, uint256 dec1, uint256 r0, uint256 r1, bool st, address t0, address t1)',
      chain: CHAIN,
    }),
  ]);

  const frxUsd = FRXUSD.toLowerCase();
  prices[frxUsd] = prices[frxUsd] ?? coins[FRXUSD_ETHEREUM]?.price;

  // RAPH has no listed price: value it against WETH in its main (volatile) pool
  const raph = RAPH.toLowerCase();
  if (prices[raph] === undefined) {
    const raphIs0 = pool.t0.toLowerCase() === raph;
    const weth = (raphIs0 ? pool.t1 : pool.t0).toLowerCase();
    const r0 = pool.r0 / pool.dec0;
    const r1 = pool.r1 / pool.dec1;
    prices[raph] = prices[weth] * (raphIs0 ? r1 / r0 : r0 / r1);
  }
  // without a RAPH price every reward would be wrong, so keep the last stored values
  if (!(prices[raph] > 0)) throw new Error(`${PROJECT}: no RAPH price`);
  return prices;
};

// Partner incentives paid through the merkle distributor. They are split like gauge
// emissions: by staked, in-range liquidity.
const getCampaigns = async (now) => {
  const length = await sdk.api2.abi.call({
    target: MERKLE_DISTRIBUTOR,
    abi: 'uint256:campaignsLength',
    chain: CHAIN,
  });
  const campaigns = await multiCall(
    CAMPAIGN_ABI,
    [...Array(Number(length)).keys()].map((i) => ({ params: [i] })),
    { target: MERKLE_DISTRIBUTOR }
  );
  return campaigns.filter((c) => Number(c.start) <= now && now < Number(c.end));
};

// Ranges of the positions each gauge holds, keyed by gauge
const getStakedPositions = async (gauges) => {
  const counts = await multiCall(
    'erc20:balanceOf',
    gauges.map((g) => ({ target: POSITION_MANAGER, params: [g] }))
  );
  const owned = gauges.flatMap((g, i) =>
    [...Array(Number(counts[i])).keys()].map((k) => ({ gauge: g, index: k }))
  );
  const ids = await multiCall(
    'function tokenOfOwnerByIndex(address, uint256) view returns (uint256)',
    owned.map((o) => ({ params: [o.gauge, o.index] })),
    { target: POSITION_MANAGER }
  );
  const positions = await multiCall(
    'function positions(uint256) view returns (uint96 nonce, address operator, address token0, address token1, int24 tickSpacing, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)',
    ids.map((id) => ({ params: [id] })),
    { target: POSITION_MANAGER }
  );
  const byGauge = {};
  owned.forEach((o, i) => {
    (byGauge[o.gauge] ??= []).push({
      tickLower: Number(positions[i].tickLower),
      tickUpper: Number(positions[i].tickUpper),
      liquidity: Number(positions[i].liquidity),
    });
  });
  return byGauge;
};

// USD value of the staked positions whose range covers the current tick. Rewards are
// split among these only, so this is what a staked position earns while in range:
// the same basis as the Raphael app and as Fables' adapter.
const getInRangeStakedUsd = (p) => {
  const sqrtPrice = Number(p.sqrtPriceX96) / 2 ** 96;
  return p.stakedPositions
    .filter(
      (r) => r.liquidity > 0 && r.tickLower <= p.tick && p.tick < r.tickUpper
    )
    .reduce((sum, r) => {
      const sqrtLow = 1.0001 ** (r.tickLower / 2);
      const sqrtHigh = 1.0001 ** (r.tickUpper / 2);
      const amount0 = r.liquidity * (1 / sqrtPrice - 1 / sqrtHigh);
      const amount1 = r.liquidity * (sqrtPrice - sqrtLow);
      return (
        sum +
        (amount0 / 10 ** p.decimals0) * p.price0 +
        (amount1 / 10 ** p.decimals1) * p.price1
      );
    }, 0);
};

const getVolumeUsd = async (p, fromBlock, toBlock) => {
  const logs = await sdk.getEventLogs({
    chain: CHAIN,
    target: p.pool,
    eventAbi: SWAP_EVENT,
    fromBlock,
    toBlock,
    onlyArgs: true,
  });
  // both legs describe the same trade, so volume is their average
  return logs.reduce(
    (sum, { amount0, amount1 }) =>
      sum +
      ((Math.abs(Number(amount0)) / 10 ** p.decimals0) * p.price0 +
        (Math.abs(Number(amount1)) / 10 ** p.decimals1) * p.price1) /
        2,
    0
  );
};

const apy = async () => {
  const now = Math.floor(Date.now() / 1000);

  const length = await sdk.api2.abi.call({
    target: FACTORY,
    abi: 'uint256:allPoolsLength',
    chain: CHAIN,
  });
  const pools = await multiCall(
    'function allPools(uint256) view returns (address)',
    [...Array(Number(length)).keys()].map((i) => ({ params: [i] })),
    { target: FACTORY }
  );

  const [
    token0s,
    token1s,
    tickSpacings,
    fees,
    unstakedFees,
    stakedLiquidities,
    slot0s,
    gauges,
  ] = await Promise.all([
    multiCall('address:token0', pools),
    multiCall('address:token1', pools),
    multiCall('int24:tickSpacing', pools),
    multiCall('uint24:fee', pools),
    multiCall('uint24:unstakedFee', pools),
    multiCall('uint128:stakedLiquidity', pools),
    multiCall(
      'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, bool unlocked)',
      pools
    ),
    multiCall(
      'function gauges(address) view returns (address)',
      pools.map((p) => ({ params: [p] })),
      { target: VOTER }
    ),
  ]);

  const tokens = [...new Set([...token0s, ...token1s])];
  const gauged = gauges.filter((g) => g !== ZERO);
  const [
    balances0,
    balances1,
    symbols,
    decimals,
    rewardRates,
    periodFinishes,
    campaigns,
    prices,
    stakedPositions,
  ] = await Promise.all([
    multiCall(
      'erc20:balanceOf',
      pools.map((p, i) => ({ target: token0s[i], params: [p] })),
      { permitFailure: true }
    ),
    multiCall(
      'erc20:balanceOf',
      pools.map((p, i) => ({ target: token1s[i], params: [p] })),
      { permitFailure: true }
    ),
    multiCall('erc20:symbol', tokens, { permitFailure: true }),
    multiCall('erc20:decimals', tokens, { permitFailure: true }),
    multiCall('uint256:rewardRate', gauged),
    multiCall('uint256:periodFinish', gauged),
    getCampaigns(now),
    getPrices([...tokens, RAPH]),
    getStakedPositions(gauged),
  ]);

  const tokenInfo = Object.fromEntries(
    tokens.map((t, i) => [t, { symbol: symbols[i], decimals: decimals[i] }])
  );
  // rewardRate stays set after periodFinish, but nothing accrues past it
  const raphPerSecond = Object.fromEntries(
    gauged.map((g, i) => [
      g,
      Number(periodFinishes[i]) > now ? rewardRates[i] / 1e18 : 0,
    ])
  );

  const data = pools
    .map((pool, i) => {
      const t0 = tokenInfo[token0s[i]];
      const t1 = tokenInfo[token1s[i]];
      // anyone can create a pool, so skip those whose tokens cannot be read
      const reads = [
        balances0[i],
        balances1[i],
        t0.symbol,
        t1.symbol,
        t0.decimals,
        t1.decimals,
      ];
      if (reads.some((r) => r == null)) return null;

      const p = {
        pool,
        token0: token0s[i],
        token1: token1s[i],
        symbol: `${t0.symbol}-${t1.symbol}`,
        decimals0: Number(t0.decimals),
        decimals1: Number(t1.decimals),
        price0: prices[token0s[i].toLowerCase()],
        price1: prices[token1s[i].toLowerCase()],
        tickSpacing: Number(tickSpacings[i]),
        fee: fees[i] / 1e6,
        unstakedFee: unstakedFees[i] / 1e6,
        stakedLiquidity: Number(stakedLiquidities[i]),
        sqrtPriceX96: slot0s[i].sqrtPriceX96,
        tick: Number(slot0s[i].tick),
        raphPerSecond: raphPerSecond[gauges[i]] ?? 0,
        stakedPositions: stakedPositions[gauges[i]] ?? [],
      };
      p.tvlUsd =
        (balances0[i] / 10 ** p.decimals0) * p.price0 +
        (balances1[i] / 10 ** p.decimals1) * p.price1;
      return p;
    })
    .filter((p) => p?.tvlUsd >= MIN_TVL_USD);

  const [fromBlock] = await utils.getBlocksByTime([now - DAY], CHAIN);
  const toBlock = (await sdk.api.util.getLatestBlock(CHAIN)).number;

  const volumes = [];
  for (let i = 0; i < data.length; i += LOG_CONCURRENCY)
    volumes.push(
      ...(await Promise.all(
        data
          .slice(i, i + LOG_CONCURRENCY)
          .map((p) => getVolumeUsd(p, fromBlock, toBlock))
      ))
    );

  const result = data.map((p, i) => {
    const volumeUsd1d = volumes[i];

    const poolCampaigns = campaigns.filter(
      (c) => c.pool.toLowerCase() === p.pool.toLowerCase()
    );
    const rewards = poolCampaigns
      .map((c) => ({
        token: c.token,
        usdPerSecond:
          (c.amount /
            10 ** Number(tokenInfo[c.token]?.decimals) /
            (Number(c.end) - Number(c.start))) *
          prices[c.token.toLowerCase()],
      }))
      .concat({
        token: RAPH,
        usdPerSecond: p.raphPerSecond * prices[RAPH.toLowerCase()],
      })
      .filter((r) => r.usdPerSecond > 0);

    const stakedUsd = getInRangeStakedUsd(p);
    const apyReward =
      stakedUsd > 0
        ? (rewards.reduce((sum, r) => sum + r.usdPerSecond, 0) * YEAR * 100) /
          stakedUsd
        : 0;

    // A staked position gives its swap fees to veRAPH voters and an unstaked one earns
    // no rewards, so the two are never earned together: report fees only where there
    // are no rewards.
    const hasRewards =
      p.stakedLiquidity > 0 &&
      (p.raphPerSecond > 0 || poolCampaigns.length > 0);
    const apyBase = hasRewards
      ? 0
      : (volumeUsd1d * p.fee * (1 - p.unstakedFee) * 365 * 100) / p.tvlUsd;

    return {
      pool: `${p.pool}-${CHAIN}`.toLowerCase(),
      chain: utils.formatChain(CHAIN),
      project: PROJECT,
      symbol: p.symbol,
      tvlUsd: p.tvlUsd,
      apyBase,
      apyReward,
      rewardTokens: apyReward > 0 ? rewards.map((r) => r.token) : [],
      underlyingTokens: [p.token0, p.token1],
      poolMeta: `CL${p.tickSpacing} - ${Number((p.fee * 100).toFixed(4))}%`,
      url: `https://www.raphael.exchange/liquidity/pool/${p.pool}`,
      volumeUsd1d,
    };
  });

  return result.filter((p) => utils.keepFinite(p));
};

module.exports = {
  protocolId: '8629',
  timetravel: false,
  apy,
  url: 'https://www.raphael.exchange/liquidity',
};
