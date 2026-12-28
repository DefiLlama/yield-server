const { getSuperstatePools } = require('../superstate-aprime/shared');

// The NAV is final once a month and can stand still for weeks, so the yield is
// measured over at least 30 days and apyWindowDays is left out: the growth over
// the last 7 days would read 0.
const apy = () =>
  getSuperstatePools({
    project: 'coinbase-cushy',
    symbol: 'CUSHY',
    fundId: 13,
    tokens: {
      solana: 'HSWt2izBvgNnxG982DcsysGikDnrgSq3EAWMYCSMGziP',
      base: '0x140c50f6db6932dc5758937c05122b7881c57f8c',
    },
    days: 30,
    maxAgeDays: 45,
  });

module.exports = {
  protocolId: '9763',
  timetravel: false,
  apy,
  url: 'https://superstate.com/assets/cushy',
};
