const crypto = require('crypto');
const utils = require('../utils');

// Folks Finance xALGO: the app's ALGO is staked by its own proposer accounts, and
// its fee is taken from their block rewards.
// https://github.com/Folks-Finance/algo-liquid-staking-contracts
const ALGOD = 'https://mainnet-api.4160.nodely.dev';
const INDEXER = 'https://mainnet-idx.4160.nodely.dev';
const APP = 1134695678;
const XALGO = 1134696561;
// Algorand pays block rewards only to online, eligible accounts in this range (ALGO).
const MIN_ELIGIBLE = 30000;
const MAX_ELIGIBLE = 70e6;

// Public key to Algorand address: base32(key + last 4 bytes of sha512/256(key)).
const toAddress = (key) => {
  const sum = crypto.createHash('sha512-256').update(key).digest().subarray(-4);
  let bits = '';
  for (const byte of Buffer.concat([key, sum]))
    bits += byte.toString(2).padStart(8, '0');
  return bits
    .match(/.{1,5}/g)
    .map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[parseInt(c.padEnd(5, '0'), 2)])
    .join('');
};

// Yearly reward rate of an eligible account, from the last 1000 blocks:
// average payout per paid block x blocks per year / online stake.
const networkRate = async () => {
  const round = (await utils.getData(`${ALGOD}/v2/status`))['last-round'];
  const { blocks } = await utils.getData(
    `${INDEXER}/v2/block-headers?min-round=${round - 1100}&max-round=${
      round - 100
    }&limit=1001`
  );
  const paid = blocks.filter((b) => b['proposer-payout'] > 0);
  const perBlock =
    paid.reduce((sum, b) => sum + b['proposer-payout'], 0) / paid.length;
  const times = blocks.map((b) => b.timestamp);
  const blockTime =
    (Math.max(...times) - Math.min(...times)) / (blocks.length - 1);
  const online = (await utils.getData(`${ALGOD}/v2/ledger/supply`))[
    'online-money'
  ];
  return ((perBlock * (365 * 86400)) / blockTime / online) * 100;
};

const apy = async () => {
  const app = await utils.getData(`${ALGOD}/v2/applications/${APP}`);
  const state = Object.fromEntries(
    app.params['global-state'].map(({ key, value }) => [
      Buffer.from(key, 'base64').toString(),
      value.uint,
    ])
  );
  const fee = state.fee / 1e4; // share of rewards
  const box = await utils.getData(
    `${ALGOD}/v2/applications/${APP}/box?name=${encodeURIComponent(
      'b64:' + Buffer.from('pr').toString('base64')
    )}`
  );
  const keys = Buffer.from(box.value, 'base64');

  // only ALGO in proposers that can be paid right now earns
  let total = 0;
  let earning = 0;
  for (let i = 0; i < state.num_proposers; i++) {
    const address = toAddress(keys.subarray(i * 32, i * 32 + 32));
    const account = await utils.getData(
      `${ALGOD}/v2/accounts/${address}?exclude=all`
    );
    const algo = account.amount / 1e6;
    total += algo;
    if (
      account.status === 'Online' &&
      account['incentive-eligible'] &&
      algo >= MIN_ELIGIBLE &&
      algo <= MAX_ELIGIBLE
    )
      earning += algo;
  }

  const coin = 'coingecko:algorand';
  const price = (
    await utils.getData(utils.getPriceApiUrl(`/prices/current/${coin}`))
  ).coins[coin].price;

  return [
    {
      pool: `${APP}-algorand`,
      chain: utils.formatChain('algorand'),
      project: 'xalgo-liquid-staking',
      symbol: 'XALGO',
      tvlUsd: total * price,
      apyBase: (await networkRate()) * (1 - fee) * (earning / total),
      underlyingTokens: ['1'],
      token: String(XALGO),
    },
  ].filter(utils.keepFinite);
};

module.exports = {
  protocolId: '3191',
  timetravel: false,
  apy,
  url: 'https://app.folks.finance/liquid-staking',
};
