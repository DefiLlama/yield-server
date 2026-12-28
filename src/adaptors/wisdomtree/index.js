const { getMintIncomePools } = require('../mintIncome');

const funds = [
  {
    symbol: 'WTGXX',
    address: '0x1fecf3d9d4fee7f2c02917a66028a48c6706c179',
    // first business day of the month
    payDays: [1, 4],
    sinceLastPayout: true,
    // 49 to 61 holders show the rate of a payout. They hold a third of the supply at
    // most, since the largest holders are not paid on chain.
    minHolders: 20,
    minSupplyShare: 0,
    otherChains: {
      arbitrum: '0xfeb26f0943c3885b2cb85a9f933975356c81c33d',
      base: '0x5096b85ed11798fddcb8b5cb27c399c04689c435',
    },
  },
];

module.exports = {
  protocolId: '6516',
  timetravel: false,
  apy: () => getMintIncomePools('wisdomtree', funds),
  url: 'https://www.wisdomtreeconnect.com',
};
