const axios = require('axios');
const {
  getStakePoolInfo,
  calcSolanaLstApy,
  getSanctumLstApy,
  getPriceApiUrl,
} = require('../utils');

const BONKSOL_MINT = 'BonK1YhkXEGLZzwtcvRTip3gAL9nCeQD7ppZBLXhtTs';
const STAKE_POOL = 'ArAQfbzsdotoKB5jJcZa3ajQrrPcWr2YQoDAEAiFxJAC';
const SOL = 'So11111111111111111111111111111111111111112';
const solKey = `solana:${SOL}`;

const apy = async () => {
  const [stakePool, priceRes, sanctumApy] = await Promise.all([
    getStakePoolInfo(STAKE_POOL),
    axios.get(getPriceApiUrl(`/prices/current/${solKey}`)),
    getSanctumLstApy(BONKSOL_MINT),
  ]);

  const solPrice = priceRes.data.coins[solKey]?.price;
  if (!solPrice) throw new Error('Unable to fetch SOL price');

  const apyBase = sanctumApy ?? calcSolanaLstApy(stakePool);
  if (apyBase == null)
    throw new Error(`Unable to fetch APY for ${BONKSOL_MINT}`);

  return [
    {
      pool: BONKSOL_MINT,
      chain: 'Solana',
      project: 'bonk-staked-sol',
      symbol: 'bonkSOL',
      tvlUsd: stakePool.tvlSol * solPrice,
      apyBase,
      underlyingTokens: [SOL],
      poolMeta: '5% rewards fee',
      url: 'https://app.sanctum.so/stake/bonkSOL',
      isIntrinsicSource: true,
    },
  ];
};

module.exports = {
  protocolId: '4994',
  timetravel: false,
  apy,
  url: 'https://bonkcoin.com/',
};
