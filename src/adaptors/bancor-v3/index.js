const utils = require('../utils');

const POOLS_URL = 'https://api-v3.bancor.network/pools';

const apy = async () => {
  const { data } = await utils.getData(POOLS_URL);

  const pools = data.map((pool) => {
    const apy =
      (((Number(pool.fees7d.usd) / 10) * 52) / Number(pool.stakedBalance.usd)) *
      100;
    return {
      pool: `bancor-${pool.poolDltId}`,
      project: 'bancor-v3',
      chain: utils.formatChain('ethereum'),
      symbol: pool.name,
      // stakedBalance is what LPs are owed, the vault can hold less than that
      tvlUsd: Math.min(
        Number(pool.stakedBalance.usd),
        Number(pool.liquidity.usd)
      ),
      apyBase: Number.isFinite(apy) ? apy : 0,

      underlyingTokens: [pool.poolDltId],
    };
  });
  return pools;
};

module.exports = {
  protocolId: '1995',
  apy,
  url: 'https://app.bancor.network/earn',
  timetravel: false,
};
