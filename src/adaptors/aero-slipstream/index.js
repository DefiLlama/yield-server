const sdk = require('@defillama/sdk');
const { getAddress } = require('ethers/lib/utils');
const utils = require('../utils');

const PROJECT = 'aero-slipstream';
const MIN_TVL_USD = 10000;
const DAY = 86400;
const PIPS = 1e6;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

// Aero CL factories (as in the TVL and volume adapters) and the token LPs are
// paid emissions in: AERO on Base, and on the other chains xAERO, which redeems
// 1:1 for AERO on Base.
//
// apyBase: the LP share of the last 24h of swap fees read from the CL pool tape.
// apyReward: the AERO the gauge paid in the last 24h, read from the voter.
// Both are divided by the whole pool TVL: staked liquidity earns AERO instead of
// fees, so the two add up to what the pool paid its LPs.
const CONFIG = {
  base: {
    chainId: 8453,
    factory: '0x9CB220581b91b0C83223012FE69688b92aD07a76',
    aero: '0x3f5bf3edac59d650d8fdf9657a71f2f904a3a4ee',
  },
  optimism: {
    chainId: 10,
    factory: '0xfeaB42D90055db3a0616249f76B6002D72266778',
    aero: '0xbdeaea5205d16f34cb40038052d91235d87b4c54',
  },
  arbitrum: {
    chainId: 42161,
    factory: '0x88a60ee77392577c355C0acb2A8d476D5a4EC03a',
    aero: '0x436a085b2751cb87db270ffa66f8d698f87bec82',
  },
  ethereum: {
    chainId: 1,
    factory: '0xF4Fd2E6c5B60c5b365cd1B96DD6245E6D60414c2',
    aero: '0x9e148c5716b5aadcfd3b71ceae9ee7a9e22c29e2',
  },
  ink: {
    chainId: 57073,
    factory: '0x7660BF2aDefC687C22906112ca323d60A00358cF',
    aero: '0x9e148c5716b5aadcfd3b71ceae9ee7a9e22c29e2',
  },
  robinhood: {
    chainId: 4663,
    factory: '0xc63d7338c178e805c544B8f897066bD3BBcBE136',
    aero: '0x9e148c5716b5aadcfd3b71ceae9ee7a9e22c29e2',
  },
  arc: {
    chainId: 5042,
    factory: '0x7F83235643181E440433400a027618Cd50879751',
    aero: '0x20077cc0d5e385a0fe9c91bbc7dc744f51559307',
  },
};

const abi = {
  allPoolsLength: 'uint256:allPoolsLength',
  allPools: 'function allPools(uint256) view returns (address)',
  clPoolTape: 'address:clPoolTape',
  token0: 'address:token0',
  token1: 'address:token1',
  tickSpacing: 'int24:tickSpacing',
  gauge: 'address:gauge',
  liquidity: 'uint128:liquidity',
  stakedLiquidity: 'uint128:stakedLiquidity',
  unstakedFee: 'uint24:unstakedFee',
  allowedCaller: 'function allowedCaller(address) view returns (address)',
  accumulators:
    'function accumulators(address) view returns ((uint40 lastSwapTimestamp, uint40 lastObservationTimestamp, uint32 swapCount, int24 lastTick, int24 intervalMaxTick, int24 intervalMinTick, int24 intervalOpenTick, uint48 volatilityCorrob, uint120 cumulativeVolume0, uint120 cumulativeVolume1, uint16 intervalSwapCount, uint120 cumulativeFee0, uint120 cumulativeFee1, uint8 volatilityRingHead, uint8 volatilityRingCount, uint120 cumulativeMevVolume0, uint120 cumulativeMevVolume1, uint8 nOver, uint120 cumulativeMevFee0, uint120 cumulativeMevFee1))',
  voter: 'address:voter',
  gaugeFactory: 'address:gaugeFactory',
  isActivated: 'function isActivated(address) view returns (bool)',
  projectedCumulativeRewardShare:
    'function projectedCumulativeRewardShare(address) view returns (uint256)',
  referralConfig:
    'function referralConfig(address) view returns ((address referral, uint256 share))',
};

const toBig = (v) => BigInt(v ?? 0);

// Registering a pool seeds the tape (cumulativeFee0 = 1) and its first swap
// discards the seed, so a reading counts as zero until that first swap.
const tapeFee = (acc, k) =>
  acc && Number(acc.lastSwapTimestamp) > 0
    ? toBig(acc[`cumulativeFee${k}`])
    : 0n;

const getChainPools = async (chain) => {
  const { chainId, factory, aero } = CONFIG[chain];
  const now = Math.floor(Date.now() / 1000);
  const [block] = await utils.getBlocksByTime([now - DAY], chain);
  const api = new sdk.ChainApi({ chain });
  const prevApi = new sdk.ChainApi({ chain, block });

  const poolCount = await api.call({
    target: factory,
    abi: abi.allPoolsLength,
  });
  const pools = await api.multiCall({
    target: factory,
    abi: abi.allPools,
    calls: [...Array(Number(poolCount)).keys()],
  });
  if (!pools.length) return [];

  const [token0s, token1s] = await Promise.all([
    api.multiCall({ abi: abi.token0, calls: pools }),
    api.multiCall({ abi: abi.token1, calls: pools }),
  ]);
  const [balances0, balances1] = await Promise.all([
    api.multiCall({
      abi: 'erc20:balanceOf',
      calls: pools.map((p, i) => ({ target: token0s[i], params: [p] })),
      permitFailure: true,
    }),
    api.multiCall({
      abi: 'erc20:balanceOf',
      calls: pools.map((p, i) => ({ target: token1s[i], params: [p] })),
      permitFailure: true,
    }),
  ]);

  const tokens = [
    ...new Set([...token0s, ...token1s, aero].map((t) => t.toLowerCase())),
  ];
  const coins = await utils.getPriceApiCoins(
    tokens.map((t) => `${chain}:${t}`)
  );
  const coin = (t) => coins[`${chain}:${t.toLowerCase()}`];
  const usd = (t, raw) => {
    const c = coin(t);
    if (!c || !Number.isFinite(c.price) || !Number.isFinite(c.decimals))
      return NaN;
    return (Number(raw) / 10 ** c.decimals) * c.price;
  };

  const kept = [];
  pools.forEach((pool, i) => {
    if (balances0[i] == null || balances1[i] == null) return;
    const tvlUsd =
      usd(token0s[i], balances0[i]) + usd(token1s[i], balances1[i]);
    if (!Number.isFinite(tvlUsd) || tvlUsd < MIN_TVL_USD) return;
    kept.push({ pool, token0: token0s[i], token1: token1s[i], tvlUsd });
  });
  if (!kept.length) return [];

  const keptPools = kept.map((p) => p.pool);
  const tape = await api.call({ target: factory, abi: abi.clPoolTape });
  const [
    symbols0,
    symbols1,
    tickSpacings,
    gauges,
    liquidity,
    stakedLiquidity,
    unstakedFees,
    tapeCallers,
    tapeNow,
    tapePrev,
  ] = await Promise.all([
    api.multiCall({
      abi: 'erc20:symbol',
      calls: kept.map((p) => p.token0),
      permitFailure: true,
    }),
    api.multiCall({
      abi: 'erc20:symbol',
      calls: kept.map((p) => p.token1),
      permitFailure: true,
    }),
    api.multiCall({ abi: abi.tickSpacing, calls: keptPools }),
    api.multiCall({ abi: abi.gauge, calls: keptPools, permitFailure: true }),
    api.multiCall({ abi: abi.liquidity, calls: keptPools }),
    api.multiCall({ abi: abi.stakedLiquidity, calls: keptPools }),
    api.multiCall({ abi: abi.unstakedFee, calls: keptPools }),
    api.multiCall({ target: tape, abi: abi.allowedCaller, calls: keptPools }),
    api.multiCall({ target: tape, abi: abi.accumulators, calls: keptPools }),
    prevApi.multiCall({
      target: tape,
      abi: abi.accumulators,
      calls: keptPools,
      permitFailure: true,
    }),
  ]);
  const hasGauge = (i) => gauges[i] && gauges[i] !== ZERO_ADDRESS;

  const gaugeIdx = kept.map((_, i) => i).filter(hasGauge);
  const gaugeList = gaugeIdx.map((i) => gauges[i]);
  const rewardsPerDay = {};
  const rewardReadFailed = new Set();
  if (gaugeList.length) {
    const voter = await api.call({ target: gaugeList[0], abi: abi.voter });
    const [activated, gaugeFactories, shareNow, sharePrev] = await Promise.all([
      api.multiCall({ target: voter, abi: abi.isActivated, calls: gaugeList }),
      api.multiCall({ abi: abi.gaugeFactory, calls: gaugeList }),
      api.multiCall({
        target: voter,
        abi: abi.projectedCumulativeRewardShare,
        calls: gaugeList,
      }),
      prevApi.multiCall({
        target: voter,
        abi: abi.projectedCumulativeRewardShare,
        calls: gaugeList,
        permitFailure: true,
      }),
    ]);
    const referrals = await api.multiCall({
      abi: abi.referralConfig,
      calls: gaugeList.map((g, j) => ({
        target: gaugeFactories[j],
        params: [g],
      })),
      permitFailure: true,
    });
    gaugeIdx.forEach((i, j) => {
      if (!activated[j] || toBig(stakedLiquidity[i]) === 0n) return;
      if (sharePrev[j] == null) {
        rewardReadFailed.add(i);
        return;
      }
      const emitted = toBig(shareNow[j]) - toBig(sharePrev[j]);
      if (emitted <= 0n) return;
      const referralShare = Number(referrals[j]?.share ?? 0) / PIPS;
      rewardsPerDay[i] = usd(aero, emitted) * (1 - Math.min(referralShare, 1));
    });
  }

  return kept
    .map((p, i) => {
      // pools the tape does not record have no fee data
      const onTape = tapeCallers[i] && tapeCallers[i] !== ZERO_ADDRESS;
      if (!onTape && !(rewardsPerDay[i] > 0)) return null;

      // Swap fees of in-range staked liquidity go to sAERO holders, and they
      // take unstakedFee() of the rest (CLPool.splitFees). LPs keep the
      // remainder, split here at the current in-range staked ratio.
      const L = toBig(liquidity[i]);
      const stakedShare =
        L > 0n ? Number(toBig(stakedLiquidity[i])) / Number(L) : 0;
      const baseReadFailed = tapePrev[i] == null;
      const lpShare =
        (1 - Math.min(stakedShare, 1)) * (1 - Number(unstakedFees[i]) / PIPS);
      let feesUsd = 0;
      for (const k of [0, 1]) {
        const fee = tapeFee(tapeNow[i], k) - tapeFee(tapePrev[i], k);
        if (fee > 0n) feesUsd += usd(k === 0 ? p.token0 : p.token1, fee);
      }
      const lpFeesUsd = feesUsd * lpShare;

      const apyBase =
        onTape && !baseReadFailed ? (lpFeesUsd * 365 * 100) / p.tvlUsd : null;
      const apyReward = rewardReadFailed.has(i)
        ? null
        : rewardsPerDay[i] > 0
        ? (rewardsPerDay[i] * 365 * 100) / p.tvlUsd
        : 0;
      const address = getAddress(p.pool);

      return {
        pool: `${p.pool}-${chain}`.toLowerCase(),
        chain: utils.formatChain(chain),
        project: PROJECT,
        symbol: `${symbols0[i] ?? ''}-${symbols1[i] ?? ''}`,
        tvlUsd: p.tvlUsd,
        apyBase,
        apyReward,
        rewardTokens: apyReward > 0 ? [aero] : [],
        underlyingTokens: [p.token0, p.token1],
        poolMeta: `CL${tickSpacings[i]} - dynamic fee`,
        url: `https://app.aero.xyz/pools/${chainId}-${address}`,
      };
    })
    .filter((p) => p && utils.keepFinite(p));
};

const apy = async () => {
  const results = await Promise.allSettled(
    Object.keys(CONFIG).map(getChainPools)
  );
  results.forEach((r, i) => {
    if (r.status === 'rejected')
      console.error(
        `${PROJECT}: ${Object.keys(CONFIG)[i]} failed`,
        r.reason?.message
      );
  });
  return results
    .filter((r) => r.status === 'fulfilled')
    .flatMap((r) => r.value);
};

module.exports = {
  protocolId: '8691',
  timetravel: false,
  apy,
  url: 'https://app.aero.xyz/liquidity/pools',
};
