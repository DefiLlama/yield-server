const axios = require('axios');
const utils = require('../utils');

const PHAR = '0x13A466998Ce03Db73aBc2d4DF3bBD845Ed1f28E7';
const PROJECT = 'pharaoh-v3';
const CHAIN = 'avalanche';
const API = 'https://gateway.kingdomsubgraph.com/avalanche/api/all-pools';

async function apy() {
  try {
    const { data } = await axios.get(API);
    const pools = (data?.pools || []).filter((p) => p.isCl && p.gaugeAddress);

    const results = [];

    for (const pool of pools) {
      const poolAddress = pool.id.toLowerCase();
      const lpApr = Number(pool.lpApr) || 0;

      const apyBase = 0;
      let apyReward = 0;
      const tickSpacing = parseInt(pool.tickSpacing);

      if (pool.recommendedRanges) {
        if (tickSpacing === 1 || tickSpacing === 5) {
          // On tickSpacing 1 pools the API sizes 'Wide' in ticks (3 ticks), not in % of price,
          // so use the widest range there (the one covering the most liquidity).
          const ranges = pool.recommendedRanges;
          const wideRange =
            ranges.find(range => range.name === 'Wide' && range.unit === 'pct') ||
            ranges.reduce((widest, range) => (!widest || range.liquidityUsd > widest.liquidityUsd ? range : widest), null);
          apyReward = wideRange ? wideRange.lpApr : lpApr;
        } else {
          const narrowRange = pool.recommendedRanges.find(range => range.name === 'Narrow');
          apyReward = narrowRange ? narrowRange.lpApr : lpApr;
        }
      } else {
        apyReward = lpApr;
      }

      results.push({
        pool: `${poolAddress}-${utils.formatChain(CHAIN)}`.toLowerCase(),
        chain: utils.formatChain(CHAIN),
        project: PROJECT,
        poolMeta: `CL ${(Number(pool.feeTier) / 10000).toFixed(2)}%`,
        symbol: `${pool.token0.symbol}-${pool.token1.symbol}`,
        tvlUsd: Number(pool.tvlUsd) || 0,
        apyBase,
        apyBase7d: 0,
        apyReward,
        rewardTokens: apyReward > 0 ? [PHAR] : [],
        underlyingTokens: [
          pool.token0.id.toLowerCase(),
          pool.token1.id.toLowerCase()
        ],
        url: `https://www.phar.gg/liquidity/${poolAddress}`,
        volumeUsd1d: Number(pool.last24hVolume) || 0,
        volumeUsd7d: Number(pool.last7dVolume) || 0,
      });
    }

    return results.filter((p) => utils.keepFinite(p));
    
  } catch (error) {
    console.error('Error fetching Pharaoh CL data:', error);
    return [];
  }
}

module.exports = {
  protocolId: '6854',
  timetravel: false,
  apy: apy,
};