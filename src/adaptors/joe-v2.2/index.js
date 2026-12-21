const liquidityBook = require('../joeLiquidityBook');

const factory = '0xb43120c4745967fa9b93e79c149e66b0f2d6fe0c';

module.exports = {
  protocolId: '4794',
  apy: liquidityBook('2.2', {
    avalanche: factory,
    monad: factory,
  }),
  url: 'https://lfj.gg/avalanche/pool',
};
