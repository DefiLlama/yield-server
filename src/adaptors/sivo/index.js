const sdk = require('@defillama/sdk');
const utils = require('../utils');

const CHAIN = 'ethereum';
const SLP = '0xda6a067d9435a28549d75dd459c0016911c26e54';
// Sivo's own Safe holds most of the supply, so it is left out of the TVL.
const SIVO_SAFE = '0x56db38470cbe98ade518c3fdf0ad4de647d81b8d';
const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const USDT = '0xdac17f958d2ee523a2206206994597c13d831ec7';
// Chainlink's SLP / USD exchange rate feed, updated once a day
const RATE_FEED = '0x0e095dD47bdE0d7cdb57a72bB98B6419dfBB505b';
const DAY = 86400;
const WINDOW_DAYS = 30;
const MAX_RATE_AGE = 3 * DAY;

// The feed sometimes jumps by 0.4 percent for one day, so a rate is the middle one
// of three answers in a row.
const middle = (rounds) => [...rounds].sort((a, b) => a.answer - b.answer)[1];

const apy = async () => {
  const now = Math.floor(Date.now() / 1000);
  const [rounds, supply, ownStock] = await Promise.all([
    utils.getFeedRounds({ chain: CHAIN, feed: RATE_FEED, count: 45 }),
    sdk.api.erc20.totalSupply({ chain: CHAIN, target: SLP }),
    sdk.api.erc20.balanceOf({ chain: CHAIN, target: SLP, owner: SIVO_SAFE }),
  ]);
  // A stopped feed would read as a yield of 0.
  if (now - rounds[0].updatedAt > MAX_RATE_AGE)
    throw new Error('sivo: the rate feed has stopped');
  const start = rounds.findIndex(
    ({ updatedAt }) => updatedAt <= rounds[0].updatedAt - WINDOW_DAYS * DAY
  );
  if (start < 0 || start + 3 > rounds.length)
    throw new Error('sivo: no rate from 30 days ago');
  const latest = middle(rounds.slice(0, 3));
  const before = middle(rounds.slice(start, start + 3));
  const rate = latest.answer / 1e8;
  const years = (latest.updatedAt - before.updatedAt) / (365 * DAY);

  return [
    {
      pool: `${SLP}-${CHAIN}`,
      chain: utils.formatChain(CHAIN),
      project: 'sivo',
      symbol: 'SLP',
      tvlUsd: ((supply.output - ownStock.output) / 1e6) * rate,
      apyBase: ((latest.answer / before.answer) ** (1 / years) - 1) * 100,
      pricePerShare: rate,
      underlyingTokens: [USDC, USDT],
    },
  ].filter(utils.keepFinite);
};

module.exports = {
  protocolId: '9765',
  timetravel: false,
  apyWindowDays: WINDOW_DAYS,
  apy,
  url: 'https://sivo.xyz',
};
