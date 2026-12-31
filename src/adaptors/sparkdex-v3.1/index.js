const axios = require('axios');
const sdk = require('@defillama/sdk');
const utils = require('../utils');

const rFLR = '0x26d460c3Cf931Fb2014FA436a49e3Af08619810e'; // Reward FLR

const calculateApy = (_apr) => {
  const APR = _apr / 100;
  const n = 365;

  // APY calculation
  const APY = (1 + APR / n) ** n - 1;
  const APYPercentage = APY * 100;

  return APYPercentage;
};

// with the fee switch on, the pool sends 1/feeProtocol of each swap fee to the
// protocol (feeProtocol reads 68, i.e. 1/4, on the large pools), so lps only earn the
// rest. token0's cut is the low nibble, token1's the high one; take the larger,
// as uniswap-v3 does. a pool whose slot0 read fails gets null, so it is dropped
// rather than shown at the gross fee
const getLpFeeShares = async (poolIds) => {
  const { output } = await sdk.api.abi.multiCall({
    abi: 'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
    calls: poolIds.map((target) => ({ target })),
    chain: 'flare',
    permitFailure: true,
  });
  const share = (n) => (n ? 1 / n : 0);
  return output.map(({ output: slot0 }) => {
    if (!slot0) return null;
    const feeProtocol = Number(slot0.feeProtocol);
    return 1 - Math.max(share(feeProtocol & 0xf), share(feeProtocol >> 4));
  });
};

// the api's tvlUSD comes from reserve0/1, which have drifted away from what
// the pools hold: WFLR-USDC.e (0x3bc1ec) holds 3.29M WFLR + 4.3k USDC.e (~$17k)
// while the api reports 13.07M WFLR + 155k USDC.e ($207k). value the pool's
// token balances at coins.llama.fi prices instead; a pool with an unpriced side
// or a failed read keeps the api tvl
const getOnchainTvls = async (pools) => {
  const tokens = (lp) => [lp.token0, lp.token1];
  const { output } = await sdk.api.abi.multiCall({
    abi: 'erc20:balanceOf',
    calls: pools.flatMap((lp) =>
      tokens(lp).map((t) => ({ target: t.address, params: [lp.id] }))
    ),
    chain: 'flare',
    permitFailure: true,
  });
  const prices = await utils.getPriceApiCoins([
    ...new Set(
      pools.flatMap((lp) => tokens(lp).map((t) => `flare:${t.address}`))
    ),
  ]);
  return pools.map((lp, i) => {
    const values = tokens(lp).map((t, j) => {
      const balance = output[2 * i + j].output;
      const price = prices[`flare:${t.address}`]?.price;
      if (balance == null || !(price > 0)) return NaN;
      return (Number(balance) / 10 ** Number(t.decimals)) * price;
    });
    const tvl = values[0] + values[1];
    return Number.isFinite(tvl) ? tvl : null;
  });
};

const apy = async () => {
  const pools = (
    await axios.get(
      'https://api.sparkdex.ai/dex/v3/pairs?chainId=14&dex=SparkDEX&version=v3_1'
    )
  ).data[0].data;

  const chain = 'Flare';
  const lpFeeShares = await getLpFeeShares(pools.map((lp) => lp.id));
  // an rpc or coins failure rejects the whole batch: fall back to the api
  // tvl for every pool instead of dropping the run
  const onchainTvls = await getOnchainTvls(pools).catch((e) => {
    console.log('sparkdex-v3.1: on-chain tvl failed, using api', e.message);
    return pools.map(() => null);
  });

  const i = pools.map((lp, idx) => {
    if (!lp.apr) return;
    if (lpFeeShares[idx] === null) return;

    const tvlUsd = onchainTvls[idx] ?? lp.tvlUSD;
    if (!(tvlUsd > 0)) return;
    // feesUSDDay is the gross swap fee (volume x fee tier)
    const feeUsd = lp.feesUSDDay * lpFeeShares[idx];

    const baseApy = (feeUsd / tvlUsd) * 365 * 100;

    let pool = {
      pool: `${lp.id}-${chain}`.toLowerCase(),
      symbol: `${lp.token0.symbol}-${lp.token1.symbol}`,
      project: 'sparkdex-v3.1',
      chain,
      tvlUsd,
      apyBase: baseApy,
      underlyingTokens: [lp.token0.address, lp.token1.address],
    };

    // Extract rFLR reward APRs
    const rFlrRewardAprs = lp.aprs.filter(
      (apr) => apr.provider === 'rFLR Rewards'
    );

    // Extract other reward APRs
    const rewardAprs = lp.aprs.filter(
      (apr) => !apr.isPoolApr && apr.provider !== 'rFLR Rewards'
    );

    // Calculate total reward APY from all sources
    const totalRewardApy = calculateApy(
      rewardAprs.reduce((sum, apr) => sum + apr.apr, 0)
    );
    const rFlrRewardApy = calculateApy(
      rFlrRewardAprs.reduce((sum, apr) => sum + apr.apr, 0)
    );

    // Add remaing rewards
    if (totalRewardApy > 0) {
      // Rewards can be swapped instantly to wFLR
      pool.apyReward = totalRewardApy;
      pool.rewardTokens = [rFLR]; // rFLR
    }

    // Add rFLR apr
    if (rFlrRewardApy > 0) {
      // rFLR can be swapped with 50% penalty instantly to wFLR or linear 12 months
      // so taking care to lower bund %50
      pool.apyReward = (pool.apyReward || 0) + rFlrRewardApy / 2;
      pool.rewardTokens = [rFLR]; // rFLR
    }

    return pool;
  });

  const result = i.filter(Boolean);

  console.log(result);

  return result;
};

module.exports = {
  protocolId: '5223',
  timetravel: false,
  apy,
  url: 'https://sparkdex.ai/pool',
};
