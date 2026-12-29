const {
  getStakePoolInfo,
  calcSolanaLstApy,
  solanaLstPricePerShare,
  getPriceApiData,
} = require('../utils');

const RAISOL = 'Ra1so1sTkvX3PorAM9ewqrsUMz9sPSbfFZ5oZUjN4oc';
const STAKE_POOL = 'RaiDhwyRoMVxLN9KD7kAXAwHbWKf1TCTe5HFSrPVJaD';
const SOL = 'So11111111111111111111111111111111111111112';
const solKey = `solana:${SOL}`;

const apy = async () => {
  const [stakePool, prices] = await Promise.all([
    getStakePoolInfo(STAKE_POOL),
    getPriceApiData(`/prices/current/${solKey}`),
  ]);

  const solPrice = prices?.coins?.[solKey]?.price;
  if (!Number.isFinite(solPrice) || solPrice <= 0)
    throw new Error('Unable to fetch SOL price');

  const tvlUsd = stakePool?.tvlSol * solPrice;
  if (!Number.isFinite(tvlUsd) || tvlUsd <= 0)
    throw new Error('Invalid raiSOL TVL');

  const apyBase = calcSolanaLstApy(stakePool);
  if (!Number.isFinite(apyBase) || apyBase <= 0)
    throw new Error('Unable to calculate raiSOL APY');

  const pricePerShare = solanaLstPricePerShare(stakePool);
  if (!Number.isFinite(pricePerShare) || pricePerShare <= 0)
    throw new Error('Invalid raiSOL price per share');

  return [
    {
      pool: RAISOL,
      token: RAISOL,
      chain: 'Solana',
      project: 'rakurai',
      symbol: 'raiSOL',
      tvlUsd,
      apyBase,
      pricePerShare,
      underlyingTokens: [SOL],
      isIntrinsicSource: true,
    },
  ];
};

module.exports = {
  protocolId: '9778',
  timetravel: false,
  apy,
  url: 'https://rakurai.io/stake',
};
