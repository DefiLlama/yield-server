const { getMintIncomePools } = require('../mintIncome');

// Subscriptions emit TransactionSettled, not the DividendDistributed read here.
const funds = [
  {
    symbol: 'iBENJI',
    address: '0x90276e9d4a023b5229e0c2e9d4b2a83fe3a2b48c',
    dividends: '0xab266e4fa5d088cc440433c3ea1e066fd710a0a5',
    otherChains: { bsc: '0x3d0a2a3a30a43a2c1c4b92033609245e819ae6a6' },
  },
  {
    symbol: 'BENJI',
    address: '0x3ddc84940ab509c11b20b76b466933f40b750dc9',
    dividends: '0x8c8bfc3151c2161a4bad77268e246a08e5d9c666',
    otherChains: {
      stellar: 'BENJI-GBHNGLLIE3KWGKCHIKMHJ5HVZHYIK7WTBE4QF5PLAKL4CJGSEU7HZIW5',
      aptos:
        '0x100589a94461253007bb31ab4511953f37aa8967e2b22077f740e492f3a1900f',
      solana: '5Tu84fKBpe9vfXeotjvfvWdWbAjy3hqsExvuHgFqFxA1',
      base: '0x60cfc2b186a4cf647486e42c42b11cc6d571d1e4',
      arbitrum: '0xb9e4765bce2609bc1949592059b17ea72fee6c6a',
      avax: '0xe08b4c1005603427420e64252a8b120cace4d122',
    },
  },
];

module.exports = {
  protocolId: '4878',
  timetravel: false,
  apy: () => getMintIncomePools('franklin-templeton', funds),
  url: 'https://digitalassets.franklintempleton.com/benji',
};
