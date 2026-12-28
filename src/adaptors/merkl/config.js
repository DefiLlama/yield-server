exports.networks = {
  1: 'ethereum',
  100: 'gnosis',
  137: 'polygon',
  10: 'optimism',
  42161: 'arbitrum',
  1101: 'polygon_zkevm',
  8453: 'base',
  60808: 'bob',
  146: 'sonic',
  43114: 'avax',
  80094: 'berachain',
  56: 'bsc',
  42220: 'celo',
  143: 'monad',
  999: 'hyperevm',
  4114: 'citrea',
  5000: 'mantle',
  9745: 'plasma',
  747474: 'katana',
  4663: 'robinhood',
  196: 'xlayer',
  988: 'stable',
  5042: 'arc',
  4217: 'tempo',
  4326: 'megaeth',
  43111: 'hemi',
};

// Chain name aliases for pool-matching helpers. Some protocols use a
// different canonical chain name than the one declared in `networks`
// for the same chainId (e.g. `hyperliquid` vs `hyperevm` on 999).
// Helpers that index Merkl opportunities by chain should index under
// every alias so callers can match using whichever name they prefer.
exports.chainAliases = {
  gnosis: ['gnosis', 'xdai'],
  hyperevm: ['hyperevm', 'hyperliquid'],
};
