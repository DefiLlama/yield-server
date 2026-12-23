const axios = require('axios');
const utils = require('../utils');

const getApy = async () => {
  const strategies = (
    await axios.get(
      'https://api.kamino.finance/strategies/metrics?env=mainnet-beta&status=LIVE'
    )
  ).data;

  const volume = (
    await axios.get(
      'https://api.kamino.finance/v2/strategies/volume?env=mainnet-beta'
    )
  ).data;

  const apy = strategies.map((p) => {
    const strategyVolume = volume.find((x) => x.strategy === p.strategy);
    return {
      pool: p.strategy,
      chain: 'Solana',
      project: 'kamino-liquidity',
      symbol: `${p.tokenA}-${p.tokenB}`,
      underlyingTokens: [p.tokenAMint, p.tokenBMint],
      rewardTokens: p.krewardMints,
      tvlUsd: Number(p.totalValueLocked),
      url: `https://app.kamino.finance/liquidity/${p.strategy}`,
      // Kamino's apy24h compounds the last 24h fee yield, so one big fee day
      // becomes an impossible APY (MPLX-SOL, 2026-12-22: a ~2.4% day
      // compounded to 566,755%). Publish the 24h fee APR instead, matching
      // DefiLlama's other fee-based pools (see dedust #3398).
      apyBase: Number(p.kaminoApy.vault.apr24h) * 100,
      apyBase7d: Number(p.kaminoApy.vault.apy7d) * 100,
      apyReward:
        p.kaminoApy.kamino.reduce(
          (partialSum, x) => partialSum + Number(x.apy),
          0
        ) * 100,
      volumeUsd1d: Number(
        strategyVolume?.kaminoVolume.find((x) => x.period === '24h')?.amount
      ),
      volumeUsd7d: Number(
        strategyVolume?.kaminoVolume.find((x) => x.period === '7d')?.amount
      ),
    };
  });

  return apy;
};

module.exports = {
  protocolId: '2062',
  apy: getApy,
  url: 'https://app.kamino.finance/',
};
