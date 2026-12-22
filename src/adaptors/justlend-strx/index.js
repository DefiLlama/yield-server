const sdk = require('@defillama/sdk');
const utils = require('../utils');

// STRXProxy: mints sTRX and holds the staked TRX
const STRX = 'TU3kjFuhtEo42tsCBtfYUAZxoqQ4yuSLQ5';
const WTRX = 'TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR';

const WEEK = 7 * 24 * 60 * 60 * 1000;
const YEAR = 365 * 24 * 60 * 60 * 1000;

// Tron nodes serve no historical state: the rate a week ago is the one the last deposit before then got
const getPastRate = async (timestamp) => {
  // TronGrid suspends a client for 5 s after a 429
  const { data } = await utils.withRetry(
    () =>
      utils.getData(
        `https://api.trongrid.io/v1/contracts/${STRX}/events?event_name=Deposit&max_block_timestamp=${timestamp}&order_by=block_timestamp,desc&limit=1`
      ),
    { delayMs: 5000 }
  );
  if (!data.length)
    throw new Error('No sTRX deposit to read the past rate from');
  const [{ result, block_timestamp }] = data;
  return {
    rate: (result.trxAmount / result.strxAmount) * 1e12, // TRX has 6 decimals, sTRX 18
    timestamp: block_timestamp,
  };
};

const apy = async () => {
  const now = Date.now();
  const past = await getPastRate(now - WEEK);

  const api = new sdk.ChainApi({ chain: 'tron' });
  const totalUnderlying = await api.call({
    target: STRX,
    abi: 'uint256:totalUnderlying',
  });
  const rate =
    (await api.call({ target: STRX, abi: 'uint256:exchangeRate' })) / 1e18;

  // sTRX's exchange rate (TRX per sTRX, net of the reserves JustLend keeps) since that deposit, annualised
  const apyBase =
    ((rate / past.rate) ** (YEAR / (now - past.timestamp)) - 1) * 100;
  if (!Number.isFinite(apyBase)) throw new Error(`Invalid APY: ${apyBase}`);

  const prices = await utils.getPriceApiCoins(['coingecko:tron']);
  const trxPrice = prices['coingecko:tron']?.price;
  if (!trxPrice) throw new Error('No TRX price');

  return [
    {
      pool: `${STRX}-tron`.toLowerCase(),
      chain: utils.formatChain('tron'),
      project: 'justlend-strx',
      symbol: 'sTRX',
      tvlUsd: (totalUnderlying / 1e6) * trxPrice,
      apyBase,
      pricePerShare: rate,
      underlyingTokens: [WTRX],
      token: STRX,
      isIntrinsicSource: true,
    },
  ];
};

module.exports = {
  protocolId: '8727',
  timetravel: false,
  apy,
  url: 'https://app.justlend.org/strx',
};
