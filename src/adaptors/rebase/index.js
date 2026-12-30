const { chains: { svm } } = require('@defillama/sdk');
const { getPriceApiCoins } = require('../utils');

const FARM = 'AaDNYuBBrDnRHTnDhAWPodyp6dhyhehYeHNzAAQit9GR';
const ROUTER = '3KJ6NJxvb9oWT5xQ4XnNhnYfXVZ6QiMqztf1KV3nxfZN';
const REBASE = '5tConchMtiR35zP76Vbz1uv8xoG5APhwchX36Cj8base';
const WSOL = 'So11111111111111111111111111111111111111112';
const FEED = 'HFbZpg79BJaX329DXhPYQEb3FYY1qGcbu79PvE4eQmej';
const OBSERVER = '9r6KKsvm1iubwQgDKstKQqyZJxXr7KYA9MvAPBvAb1R';
const SOL_USD = '7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE';
const RECEIVER = 'rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ';
const SOL_FEED_ID = 'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d';
const CLOCK = 'SysvarC1ock11111111111111111111111111111111';
const MAX = (1n << 64n) - 1n;
const SOL_KEY = `solana:${WSOL}`;
const REBASE_KEY = `solana:${REBASE}`;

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

function rewardPrice(data, now) {
  const age = now - data.readBigUInt64LE(0);
  const price = data.readBigUInt64LE(8);
  if (data.toString('ascii', 512) !== 'ATHREF02' || !data.subarray(0, 32).equals(data.subarray(32, 64)) ||
      age < 0n || age > 90n || !price || price > data.readBigUInt64LE(16))
    throw new Error('Invalid or stale reBase observer price');
  return Number(price) / 1e9; // filtered lamports per whole reBase
}

function solPrice(data, now) {
  // Pyth PriceUpdateV2 with Full verification and a fixed SOL/USD feed ID.
  const age = now - data.readBigInt64LE(93);
  const price = data.readBigInt64LE(73);
  if (data.toString('hex', 0, 8) !== '22f123639d7ef4cd' || data[40] !== 1 ||
      data.toString('hex', 41, 73) !== SOL_FEED_ID || data.readInt32LE(89) !== -8 ||
      age < -5n || age > 180n || price <= 0n || data.readBigUInt64LE(81) * 20n > price)
    throw new Error('Invalid or stale Pyth SOL/USD price');
  return Number(price) / 1e8;
}

async function apy() {
  const [[ledger, observer, pyth, clock], prices] = await Promise.all([
    svm.getAccounts({
      chain: 'solana',
      commitment: 'finalized',
      accounts: [FARM, FEED, SOL_USD, CLOCK],
    }),
    getPriceApiCoins([SOL_KEY, REBASE_KEY]),
  ]);
  const farm = decode(ledger, ROUTER, 73);
  if (farm[0] !== 2) throw new Error('Unknown reBase farm version');
  const staked = Number(farm.readBigUInt64LE(1)) / 1e9;
  if (!staked) return [];

  const now = decode(clock, 'Sysvar1111111111111111111111111111111111111', 40).readBigInt64LE(32);
  // coins.llama.fi first; Pyth and the reBase observer are the fallback.
  const solUsd = prices[SOL_KEY]?.price > 0
    ? prices[SOL_KEY].price
    : solPrice(decode(pyth, RECEIVER, 134), now);
  const rebaseUsd = prices[REBASE_KEY]?.price > 0
    ? prices[REBASE_KEY].price
    : rewardPrice(decode(observer, OBSERVER, 520), now) * solUsd;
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
