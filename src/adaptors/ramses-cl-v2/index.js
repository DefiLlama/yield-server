const axios = require('axios');
const utils = require('../utils');

const RAM = '0x555570a286f15ebdfe42b66ede2f724aa1ab5555';
const PROJECT = 'ramses-cl-v2';
const CHAIN = 'hyperliquid';
const GATEWAY_API = 'https://gateway.kingdom.dev/hyperevm/api/all-pools';

async function apy() {
  // Fetch APR data from gateway API (let errors propagate for retry logic)
  const res = await axios.get(GATEWAY_API);
  if (!res.data || !Array.isArray(res.data.pools)) {
    throw new Error('Invalid gateway API response');
  }
  const gatewayPools = res.data.pools;

  const results = [];

  for (const apiData of gatewayPools) {
    if (!apiData.isCl || !apiData.gaugeAddress) continue;

    const poolAddress = apiData.id.toLowerCase();

    let apyBase = 0;
    let apyReward = 0;

    if (apiData.recommendedRanges?.length) {
      const tickSpacing = parseInt(apiData.tickSpacing);
      // Stable pairs (tight tick spacing) use Wide, volatile use Narrow
      const rangeName =
        tickSpacing === 1 || tickSpacing === 5 ? 'Wide' : 'Narrow';
      // On tickSpacing 1 pools the API sizes 'Wide' in ticks (3 ticks), not in % of price,
      // so use the widest range there (the one covering the most liquidity).
      const ranges = apiData.recommendedRanges;
      const range =
        rangeName === 'Wide'
          ? ranges.find((r) => r.name === 'Wide' && r.unit === 'pct') ||
            ranges.reduce((widest, r) => (!widest || r.liquidityUsd > widest.liquidityUsd ? r : widest), null)
          : ranges.find((r) => r.name === rangeName);

      if (range) {
        apyBase = Number(range.feeApr) || 0;
        apyReward = Number(range.rewardApr) || 0;
      } else {
        apyBase = Number(apiData.feeApr) || 0;
        apyReward = Number(apiData.rewardApr) || 0;
      }
    } else {
      apyBase = Number(apiData.feeApr) || 0;
      apyReward = Number(apiData.rewardApr) || 0;
    }

    results.push({
      pool: `${poolAddress}-${utils.formatChain(CHAIN)}`.toLowerCase(),
      chain: utils.formatChain(CHAIN),
      project: PROJECT,
      poolMeta: `CL ${(Number(apiData.feeTier) / 10000).toFixed(2)}%`,
      symbol: `${apiData.token0.symbol}-${apiData.token1.symbol}`,
      tvlUsd: Number(apiData.tvlUsd) || 0,
      apyBase,
      apyReward,
      rewardTokens: apyReward > 0 ? [RAM] : [],
      underlyingTokens: [
        apiData.token0.id.toLowerCase(),
        apiData.token1.id.toLowerCase(),
      ],
      url: `https://www.ramses.xyz/liquidity/${poolAddress}?chainId=999`,
      volumeUsd1d: Number(apiData.last24hVolume) || 0,
      volumeUsd7d: Number(apiData.last7dVolume) || 0,
    });
  }

  return results.filter((p) => utils.keepFinite(p));
}

module.exports = {
  protocolId: '8058',
  timetravel: false,
  apy: apy,
};
