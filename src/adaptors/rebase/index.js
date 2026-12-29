const { chains: { svm } } = require('@defillama/sdk');
const { getPriceApiCoins } = require('../utils');

const FARM = 'AaDNYuBBrDnRHTnDhAWPodyp6dhyhehYeHNzAAQit9GR';
const ROUTER = '3KJ6NJxvb9oWT5xQ4XnNhnYfXVZ6QiMqztf1KV3nxfZN';
const REBASE = '5tConchMtiR35zP76Vbz1uv8xoG5APhwchX36Cj8base';
const WSOL = 'So11111111111111111111111111111111111111112';
const CLOCK = 'SysvarC1ock11111111111111111111111111111111';
const MAX = (1n << 64n) - 1n;

function decode(account, owner, size) {
  if (!account || account.owner !== owner || account.executable || account.data[1] !== 'base64')
    throw new Error('Unexpected Solana account');
  const data = Buffer.from(account.data[0], 'base64');
  if (data.length !== size) throw new Error('Unexpected account length');
  return data;
}

// Mirror the farm's integer emission schedule through the Solana clock. A tier
// can advance between writes to the ledger. Burns never undo a halving.
function dailyRewards(farm, now) {
  let elapsed = now - farm.readBigUInt64LE(9);
  let issued = farm.readBigUInt64LE(33);
  let remainder = farm.readBigUInt64LE(41);
  let supply = farm.readBigUInt64LE(49);
  const peak = farm.readBigUInt64LE(57);
  const claimed = farm.readBigUInt64LE(65);
  if (elapsed < 0n || remainder >= 86400n || supply > peak || peak < 100000000000n ||
      claimed > issued || issued - claimed > supply)
    throw new Error('Invalid reBase ledger');

  let daily = 5200000000n; // 5,200 reBase in six-decimal units
  let next = 200000000000n;
  while (next <= peak) {
    daily >>= 1n;
    next *= 2n;
  }
  while (supply < MAX && issued < MAX) {
    const toNext = (next < MAX ? next : MAX) - supply;
    const room = toNext < MAX - issued ? toNext : MAX - issued;
    const seconds = (room * 86400n - remainder + daily - 1n) / daily;
    if (elapsed < seconds) return Number(daily) / 1e6;
    elapsed -= seconds;
    supply += room;
    issued += room;
    remainder = 0n;
    daily >>= 1n;
    next *= 2n;
  }
  return 0;
}

async function apy() {
  const SOL_KEY = `solana:${WSOL}`;
  const REBASE_KEY = `solana:${REBASE}`;
  const [[ledger, clock], prices] = await Promise.all([
    svm.getAccounts({
      chain: 'solana',
      commitment: 'finalized',
      accounts: [FARM, CLOCK],
    }),
    getPriceApiCoins([SOL_KEY, REBASE_KEY]),
  ]);
  const farm = decode(ledger, ROUTER, 73);
  if (farm[0] !== 2) throw new Error('Unknown reBase farm version');
  const staked = Number(farm.readBigUInt64LE(1)) / 1e9;
  if (!staked) return [];

  const solUsd = prices[SOL_KEY]?.price;
  if (!(solUsd > 0)) throw new Error('Missing SOL price');
  // The reward is only shown once reBase is priced on coins.llama.fi.
  const rebaseUsd = prices[REBASE_KEY]?.price;
  if (!(rebaseUsd > 0)) {
    console.log('reBase is not priced on coins.llama.fi yet');
    return [];
  }

  const now = decode(clock, 'Sysvar1111111111111111111111111111111111111', 40).readBigInt64LE(32);
  const tvlUsd = staked * solUsd;
  return [{
    pool: FARM + '-solana',
    chain: 'Solana',
    project: 'rebase',
    symbol: 'SOL',
    tvlUsd,
    // Gross, annualized mining rewards. No automatic compounding.
    apyReward: (dailyRewards(farm, now) * rebaseUsd * 365 * 100) / tvlUsd,
    underlyingTokens: [WSOL],
    rewardTokens: [REBASE],
    poolMeta: 'Earn reBase',
  }];
}

module.exports = {
  protocolId: '9741',
  timetravel: false,
  apy,
  url: 'https://rebase.ag/farm',
};
