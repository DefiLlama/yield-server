const sdk = require('@defillama/sdk');
const utils = require('../utils');

const POOLS_URL = 'https://api-v3.bancor.network/pools';
const POOL_COLLECTION = '0xde1B3CcfC45e3F5bff7f43516F2Cd43364D883E4';

const apy = async () => {
  const [{ data }, { output: networkFeePPM }] = await Promise.all([
    utils.getData(POOLS_URL),
    sdk.api.abi.call({
      target: POOL_COLLECTION,
      abi: 'function networkFeePPM() view returns (uint32)',
      chain: 'ethereum',
    }),
  ]);
  // 100% since the Oct 2023 DAO vote, so LPs keep no trading fees
  const lpShare = 1 - Number(networkFeePPM) / 1e6;

  const pools = data.map((pool) => {
    const apy =
      ((Number(pool.fees7d.usd) * lpShare * 52) /
        Number(pool.stakedBalance.usd)) *
      100;
    // the vault can hold less than stakedBalance; tradingLiquidityTKN is 0 for trading-disabled pools
    const held = pool.tradingEnabled
      ? Number(pool.tradingLiquidityTKN.usd)
      : Number(pool.liquidity.usd);
    return {
      pool: `bancor-${pool.poolDltId}`,
      project: 'bancor-v3',
      chain: utils.formatChain('ethereum'),
      symbol: pool.name,
      tvlUsd: Math.min(Number(pool.stakedBalance.usd), held),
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
