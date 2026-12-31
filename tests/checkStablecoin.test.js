const { checkStablecoin } = require('../src/adaptors/checkStablecoin');

const sol = 'So11111111111111111111111111111111111111112';
const usdc = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const stablecoins = ['rai', 'usdc', 'usdt'];

test.each([
  ['raiSOL', [sol]],
  ['USDC-RAISOL', [usdc, sol]],
])('rejects %s when sol is an underlying token', (symbol, underlyingTokens) => {
  const pool = { chain: 'Solana', symbol, underlyingTokens };
  expect(checkStablecoin(pool, stablecoins)).toBe(false);
});

test.each([
  { symbol: 'RAI', chain: 'Ethereum' },
  { symbol: 'USDC-USDT', underlyingTokens: null },
  { symbol: 'USDC', chain: 'Solana', underlyingTokens: [usdc], rewardTokens: [sol] },
  { symbol: 'aUSDC', chain: 'Solana', underlyingTokens: [sol.toLowerCase()] },
  { symbol: 'USDT', chain: 'Ethereum', underlyingTokens: [sol] },
])('preserves stablecoin matches for $symbol', (pool) => {
  expect(checkStablecoin(pool, stablecoins)).toBe(true);
});
