const utils = require('../utils');

// STRXProxy: mints sTRX and holds the staked TRX
const STRX = 'TU3kjFuhtEo42tsCBtfYUAZxoqQ4yuSLQ5';
const WTRX = 'TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR';

const WEEK = 7 * 24 * 60 * 60 * 1000;
const YEAR = 365 * 24 * 60 * 60 * 1000;

// Events, not contract calls: public Tron nodes often refuse calls and serve no historical state
const getLastEvent = async (name, timestamp) => {
  // TronGrid suspends a client for 5 s after a 429
  const { data } = await utils.withRetry(
    () =>
      utils.getData(
        `https://api.trongrid.io/v1/contracts/${STRX}/events?event_name=${name}&max_block_timestamp=${timestamp}&order_by=block_timestamp,desc&limit=1`
      ),
    { delayMs: 5000 }
  );
  if (!data.length) throw new Error(`No sTRX ${name} event`);
  return data[0];
};

// A deposit mints sTRX at the current exchange rate
const getRate = async (timestamp) => {
  const { result, block_timestamp } = await getLastEvent('Deposit', timestamp);
  return {
    rate: (result.trxAmount / result.strxAmount) * 1e12, // TRX has 6 decimals, sTRX 18
    timestamp: block_timestamp,
  };
};

const apy = async () => {
  const now = Date.now();
  const current = await getRate(now);
  const past = await getRate(current.timestamp - WEEK);
  const { result } = await getLastEvent('UpdateTotalUnderlying', now);

  // sTRX's exchange rate (TRX per sTRX, net of the reserves JustLend keeps) between the two deposits, annualised
  const apyBase =
    ((current.rate / past.rate) **
      (YEAR / (current.timestamp - past.timestamp)) -
      1) *
    100;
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
      tvlUsd: (result.newTotalUnderlying / 1e6) * trxPrice,
      apyBase,
      pricePerShare: current.rate,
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
