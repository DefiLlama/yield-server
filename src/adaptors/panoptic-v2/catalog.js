const sharedRiskEngine = '0x000000000000ffada7c641e2ad6b13b51b50cc94';
const alternateRiskEngine = '0x000000000000ffe5efdb5ae76b9200263c58b4c0';

const chains = [
  {
    slug: 'ethereum',
    name: 'Ethereum',
    subgraph: 'mainnet/v2_prod',
    indexer: 'mainnet-candle-indexer-mainnet',
    poolManager: '0x000000000004444c5dc75cB358380D2e3dE08A90',
    engines: [sharedRiskEngine, alternateRiskEngine],
    excluded: new Set([
      '0x000000007588b488d180899cdea2080a886d2441',
      '0x00000000b8dc165cc8e838eab940a873826cbcd6',
      '0x00000000d329441c544c087da712d44353c25086',
      '0x9bb5a62102ee85a23222059646db9c00842a7a56',
      '0x0f34e6fcda264349db10d445bd95f529cbe88090',
    ]),
  },
  {
    slug: 'robinhood',
    name: 'Robinhood Chain',
    subgraph: 'robinhood/v2_prod',
    indexer: 'candle-indexer-robinhood',
    poolManager: '0x8366a39cc670b4001a1121b8f6a443a643e40951',
    engines: [sharedRiskEngine],
  },
  {
    slug: 'base',
    name: 'Base',
    subgraph: 'base/2.7.0',
    indexer: 'base-candle-indexer',
    poolManager: '0x498581ff718922c3f8e6a244956af099b2652b2b',
    engines: [sharedRiskEngine, alternateRiskEngine],
  },
  {
    slug: 'arbitrum',
    name: 'Arbitrum',
    subgraph: 'arbitrum/2.7.0',
    indexer: 'candle-indexer-arbitrum',
    poolManager: '0x360e68faccca8ca495c1b759fd9eee466db9fb32',
    engines: [sharedRiskEngine, alternateRiskEngine],
  },
  {
    slug: 'ink',
    name: 'Ink',
    subgraph: 'ink/2.7.0',
    indexer: 'ink-candle-indexer',
    engines: [sharedRiskEngine],
  },
  {
    slug: 'unichain',
    name: 'Unichain',
    subgraph: 'unichain/2.7.0',
    indexer: 'candle-indexer-unichain',
    poolManager: '0x1f98400000000000000000000000000000000004',
    engines: [sharedRiskEngine],
  },
  {
    slug: 'bsc',
    route: 'bnb',
    name: 'Binance',
    subgraph: 'bnb/2.7.0',
    indexer: 'candle-indexer-bnb',
    poolManager: '0x28e2ea090877bf75740558f6bfb36a5ffee9e9df',
    engines: [alternateRiskEngine],
  },
];

const defi = new Set([
  'UNI',
  'AAVE',
  'LINK',
  'LIT',
  'ENA',
  'ONDO',
  'DRV',
  'EIGEN',
  'PENDLE',
  'ETHFI',
  'SYRUP',
  'ZRO',
]);
const stables = new Set(['USDC', 'USDT', 'USDG']);
const eth = new Set(['ETH', 'WETH']);

// The one-day width tracks used by /markets, including Robinhood's special SPY pools.
function dayWidth(config, pool) {
  const a = pool.token0.symbol.toUpperCase();
  const b = pool.token1.symbol.toUpperCase();
  const has = (symbol) => a === symbol || b === symbol;
  const matches = (group, tokenGroup) =>
    (group.has(a) && tokenGroup.has(b)) || (group.has(b) && tokenGroup.has(a));
  if (
    (has('USDG') && (has('SPY') || has('QQQ'))) ||
    (config.slug === 'robinhood' &&
      [
        '0xe5923c8a8be481ec89a2ca784a2bbfa4235de6d88f92260fd66b660c4babf907',
        '0xfe2a80bb5618fd14984b92ca6d45bf5ba67443ddb1435e28b2e48df2fc1526cd',
      ].includes(pool.id))
  )
    return 180;
  if (
    (has('USDG') && (has('AAPL') || has('GOOGL') || has('GLD'))) ||
    (has('WBTC') && (eth.has(a) || eth.has(b)))
  )
    return 240;
  if (matches(eth, defi)) return 720;
  if (matches(stables, defi)) return 1200;
  return 720;
}

module.exports = { chains, dayWidth };
