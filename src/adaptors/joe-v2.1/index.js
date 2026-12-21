const liquidityBook = require('../joeLiquidityBook');

const factory = '0x8e42f2f4101563bf679975178e880fd87d3efd4e';

module.exports = {
  protocolId: '2906',
  apy: liquidityBook('2.1', {
    avalanche: factory,
    arbitrum: factory,
    ethereum: '0xdc8d77b69155c7e68a95a4fb0f06a71ff90b943a',
  }),
  url: 'https://lfj.gg/avalanche/pool',
};
