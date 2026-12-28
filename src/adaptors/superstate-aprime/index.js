const { getSuperstatePools } = require('./shared');

const apy = () =>
  getSuperstatePools({
    project: 'superstate-aprime',
    symbol: 'APRIME',
    fundId: 25,
    tokens: {
      ethereum: '0x7938a8f2e1ad8abba8ee11d55d15b835ca71d43f',
      solana: '9qmge23oBaRSZSRvTQnHkD1NX24QwgmCVhZKTxN6UNLe',
      tempo: '0x20c000000000000000000000ad67390b0a49d632',
    },
    days: 7,
    maxAgeDays: 10,
  });

module.exports = {
  protocolId: '9762',
  timetravel: false,
  apy,
  url: 'https://superstate.com/assets/aprime',
};
