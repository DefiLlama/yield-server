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

      // Gauged pools send swap fees to voters, so LPs earn only REX emissions, and a dead
      // gauge emits none. The API's fee APR (dead-gauge pools) is sized on a few ticks of
      // liquidity, so it is not published.
      const apyBase = 0;
      let apyReward = 0;
      if (pool.gauge.isAlive) {
        const tickSpacing = parseInt(pool.tickSpacing);
        const name = tickSpacing === 1 || tickSpacing === 5 ? 'Wide' : 'Narrow';
        const range = (pool.recommendedRangesNew || []).find((r) => r.name === name);
        apyReward = Number(range ? range.rewardApr : pool.lpApr - (pool.feeApr || 0)) || 0;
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