const crypto = require('crypto');
const utils = require('../utils');

// Réti is on-chain only: a registry app lists validators, each with up to 24 pool apps.
// https://github.com/algorandfoundation/reti
const ALGOD = 'https://mainnet-api.4160.nodely.dev';
const INDEXER = 'https://mainnet-idx.4160.nodely.dev';
const REGISTRY = 2714516089;
const MIN_TVL_USD = 10000;
// Algorand pays block rewards only to online, eligible accounts in this range (ALGO).
const MIN_ELIGIBLE = 30000;
const MAX_ELIGIBLE = 70e6;
// A validator holding more than this share of online stake is saturated: the
// contract diminishes its stakers' reward and sends the excess to the fee sink.
const SATURATION_SHARE = 0.1;

const globalState = async (id) =>
  Object.fromEntries(
    (
      (await utils.getData(`${ALGOD}/v2/applications/${id}`)).params[
        'global-state'
      ] || []
    ).map(({ key, value }) => [
      Buffer.from(key, 'base64').toString(),
      value.uint,
    ])
  );

// An app's account address: base32(sha512/256("appID" + id) + 4 checksum bytes).
const appAddress = (id) => {
  const seed = Buffer.alloc(13);
  seed.write('appID');
  seed.writeBigUInt64BE(BigInt(id), 5);
  const sha = (b) => crypto.createHash('sha512-256').update(b).digest();
  const key = sha(seed);
  const bytes = Buffer.concat([key, sha(key).subarray(-4)]);
  let bits = '';
  for (const byte of bytes) bits += byte.toString(2).padStart(8, '0');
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
  return {
    rate: ((perBlock * (365 * 86400)) / blockTime / online) * 100,
    saturation: (online / 1e6) * SATURATION_SHARE,
  };
};

// ValidatorInfo as ABI-encoded in the registry box 'v' + validator id.
const validator = async (id) => {
  const name = Buffer.alloc(9);
  name.write('v');
  name.writeBigUInt64BE(BigInt(id), 1);
  const box = await utils.getData(
    `${ALGOD}/v2/applications/${REGISTRY}/box?name=${encodeURIComponent(
      'b64:' + name.toString('base64')
    )}`
  );
  const b = Buffer.from(box.value, 'base64');
  const u64 = (o) => Number(b.readBigUInt64BE(o));
  const pools = [];
  for (let i = 0; i < 24; i++) {
    const o = 268 + i * 18;
    if (u64(o)) pools.push({ appId: u64(o), staked: u64(o + 10) / 1e6 });
  }
  return {
    id,
    gated: b[80] !== 0,
    commission: b.readUInt32BE(173) / 1e4, // percent
    sunsetOn: u64(226),
    pools,
  };
};

const apy = async () => {
  const numValidators = (await globalState(REGISTRY)).numV;
  const { rate, saturation } = await networkRate();
  const coin = 'coingecko:algorand';
  const price = (
    await utils.getData(utils.getPriceApiUrl(`/prices/current/${coin}`))
  ).coins[coin].price;
  const now = Date.now() / 1000;

  const result = [];
  for (let id = 1; id <= numValidators; id++) {
    const v = await validator(id);
    if (v.sunsetOn && v.sunsetOn < now) continue;
    const staked = v.pools.reduce((sum, p) => sum + p.staked, 0);
    if (staked * price < MIN_TVL_USD) continue;

    // only stake in pools that can be paid right now earns
    let earning = 0;
    for (const p of v.pools.filter((x) => x.staked > 0)) {
      const account = await utils.getData(
        `${ALGOD}/v2/accounts/${appAddress(p.appId)}?exclude=all`
      );
      const algo = account.amount / 1e6;
      if (
        account.status === 'Online' &&
        account['incentive-eligible'] &&
        algo >= MIN_ELIGIBLE &&
        algo <= MAX_ELIGIBLE
      )
        earning += p.staked;
    }

    // share of the reward that reaches stakers (StakingPool.epochBalanceUpdate)
    const kept =
      staked > saturation
        ? Math.min(saturation / staked, 1 - v.commission / 100)
        : 1 - v.commission / 100;

    result.push({
      pool: `${REGISTRY}-${id}-algorand`,
      chain: utils.formatChain('algorand'),
      project: 'reti-pooling',
      symbol: 'ALGO',
      tvlUsd: staked * price,
      apyBase: rate * kept * (earning / staked),
      underlyingTokens: ['1'],
      token: null,
      poolMeta: `Validator ${id}, ${v.commission}% commission${
        v.gated ? ', gated' : ''
      }`,
      url: 'https://reti.nodely.io',
    });
  }

  return result.filter(utils.keepFinite);
};

module.exports = {
  protocolId: '5664',
  timetravel: false,
  apy,
};
