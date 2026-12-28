const sdk = require('@defillama/sdk');
const utils = require('../utils');

const CHAIN = 'ethereum';
const IUSPC = '0xdc807c3a618b6b1248481783def7ed76700b9ec6';
const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
// Chainlink's USPC NAV feed, updated once a day
const NAV_FEED = '0x02ae69C812DD749c32afb4F1723F6833EeF3d7a3';
const DAY = 86400;
const WINDOW_DAYS = 7;
const MAX_NAV_AGE = 3 * DAY;

const apy = async () => {
  const now = Math.floor(Date.now() / 1000);
  const [rounds, supply] = await Promise.all([
    utils.getFeedRounds({ chain: CHAIN, feed: NAV_FEED, count: 12 }),
    sdk.api.erc20.totalSupply({ chain: CHAIN, target: IUSPC }),
  ]);
  const latest = rounds[0];
  // A stopped feed would read as a yield of 0.
  if (now - latest.updatedAt > MAX_NAV_AGE)
    throw new Error('coinshift: the NAV feed has stopped');
  const before = rounds.find(
    ({ updatedAt }) => updatedAt <= latest.updatedAt - WINDOW_DAYS * DAY
  );
  if (!before) throw new Error('coinshift: no NAV from 7 days ago');
  const nav = latest.answer / 1e18;
  const years = (latest.updatedAt - before.updatedAt) / (365 * DAY);

  return [
    {
      pool: `${IUSPC}-${CHAIN}`,
      chain: utils.formatChain(CHAIN),
      project: 'coinshift',
      symbol: 'iUSPC',
      tvlUsd: (supply.output / 1e6) * nav,
      apyBase: ((latest.answer / before.answer) ** (1 / years) - 1) * 100,
      pricePerShare: nav,
      underlyingTokens: [USDC],
    },
  ].filter(utils.keepFinite);
};

module.exports = {
  protocolId: '9764',
  timetravel: false,
  apyWindowDays: WINDOW_DAYS,
  apy,
  url: 'https://www.coinshift.xyz',
};
