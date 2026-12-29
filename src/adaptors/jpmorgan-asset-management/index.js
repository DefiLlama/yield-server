const { getMintIncomePools } = require('../mintIncome');

const project = 'jpmorgan-asset-management';
// In points. The two funds were never more than 0.16 apart since May 2026.
const MAX_GAP = 0.25;

// Friday's income holds the weekend. Subscriptions go through the same mint
// function as income, hours before it.
const funds = [
  {
    symbol: 'JLTXX',
    address: '0x09864f52b035ae22ee739dfa5c748fa080d07bd8',
    otherChains: { solana: 'J4cTuCH6frt4AnEmKfMS2k8hsUf7K94PV62sjUJno8Cz' },
    paysAhead: true,
  },
  {
    symbol: 'MONY',
    address: '0x6a7c6aa2b8b8a6a891de552bdeffa87c3f53bd46',
    paysAhead: true,
  },
];

// MONY has one holder, so nobody confirms that a mint is income and not a purchase.
// JLTXX holds the same kind of assets and pays on the same days.
const isConfirmed = (pool, pools) => {
  if (pool.symbol !== 'MONY') return true;
  const jltxx = pools.find(({ symbol }) => symbol === 'JLTXX');
  if (jltxx && Math.abs(pool.apyBase - jltxx.apyBase) <= MAX_GAP) return true;
  console.error(
    `${project} MONY: ${pool.apyBase} is not confirmed by JLTXX (${jltxx?.apyBase}), pool skipped`
  );
  return false;
};

const apy = async () => {
  const pools = await getMintIncomePools(project, funds);
  return pools.filter((pool) => isConfirmed(pool, pools));
};

module.exports = {
  protocolId: '9768',
  timetravel: false,
  apy,
  url: 'https://am.jpmorgan.com',
};
