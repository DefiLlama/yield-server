const axios = require('axios');
const utils = require('../utils');

const REX = '0xEfD81eeC32B9A8222D1842ec3d99c7532C31e348';
const PROJECT = 'etherex-cl';
const CHAIN = 'linea';
const API = 'https://etherex-api-production.up.railway.app/mixed-pairs?includeTokens=False';

async function apy() {
  try {
    const { data } = await axios.get(API);
    const pools = (data?.pairs || []).filter((p) => p.feeTier != null && p.gauge?.id);

    const results = [];

    for (const pool of pools) {
      const poolAddress = pool.id.toLowerCase();
      const lpApr = Number(pool.lpApr) || 0;

      const apyBase = 0;
      let apyReward = 0;
      const tickSpacing = parseInt(pool.tickSpacing);

      if (pool.recommendedRangesNew) {
        if (tickSpacing === 1 || tickSpacing === 5) {
          const wideRange = pool.recommendedRangesNew.find(range => range.name === 'Wide');
          apyReward = wideRange ? wideRange.lpApr : lpApr;
        } else {
          const narrowRange = pool.recommendedRangesNew.find(range => range.name === 'Narrow');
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
        symbol: `${pool.symbol0}-${pool.symbol1}`,
        tvlUsd: Number(pool.totalValueLockedUSD) || 0,
        apyBase,
        apyBase7d: 0,
        apyReward,
        rewardTokens: apyReward > 0 ? [REX] : [],
        underlyingTokens: [
          pool.token0.toLowerCase(),
          pool.token1.toLowerCase()
        ],
        url: `https://www.etherex.finance/liquidity/${poolAddress}`,
        volumeUsd1d: Number(pool.stats?.last_24h_vol) || 0,
        volumeUsd7d: Number(pool.stats?.last_7d_vol) || 0,
      });
    }

    return results.filter((p) => utils.keepFinite(p));
    
  } catch (error) {
    console.error('Error fetching Etherex CL data:', error);
    return [];
  }
}

module.exports = {
  protocolId: '6502',
  timetravel: false,
  apy: apy,
};