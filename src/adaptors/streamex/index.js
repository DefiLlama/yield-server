const sdk = require('@defillama/sdk');
const utils = require('../utils');

const CHAIN = 'base';
const GLDY = '0x632db1aaace73401a5dc8cde6e9062b8ec0fd819';
const ZERO = '0x0000000000000000000000000000000000000000';
const TRANSFER =
  'event Transfer(address indexed from, address indexed to, uint256 value)';
const DAY = 86400;
const LOG_BLOCK_RANGE = 9000;
const PAYOUTS_PER_YEAR = 12;
// Payouts come 27 to 34 days apart.
const LOOKBACK_DAYS = 45;
// A payout mints to all holders in one transaction, each in proportion to what it
// holds. A purchase does not.
const MIN_RECEIVERS = 5;
const SAME_SHARE = 0.02;
const MAX_PAYOUT_SHARE = 0.01;

const supplyAt = async (block) => {
  const { output } = await sdk.api.erc20.totalSupply({
    chain: CHAIN,
    target: GLDY,
    block,
  });
  return Number(output);
};

// receivers: { amount, before }, before being the balance held until then. The part
// of its balance most receivers got, or null when they got different parts.
const payoutShare = (receivers) => {
  if (receivers.length < MIN_RECEIVERS) return null;
  const shares = receivers
    .map(({ amount, before }) => amount / before)
    .sort((a, b) => a - b);
  const middle = shares[Math.floor(shares.length / 2)];
  const same = shares.filter((s) => Math.abs(s / middle - 1) < SAME_SHARE);
  return same.length * 2 > shares.length && middle < MAX_PAYOUT_SHARE
    ? middle
    : null;
};

const findPayoutShare = async (fromBlock, toBlock) => {
  const logs = await sdk.getEventLogs({
    chain: CHAIN,
    target: GLDY,
    eventAbi: TRANSFER,
    fromBlock,
    toBlock,
  });
  // newest first, so the last payout wins when the range holds two
  const mints = logs
    .filter(({ args }) => args.from === ZERO)
    .sort(
      (a, b) => b.blockNumber - a.blockNumber || b.logIndex - a.logIndex
    );
  for (const hash of new Set(mints.map((log) => log.transactionHash))) {
    const receipts = mints.filter((log) => log.transactionHash === hash);
    if (receipts.length < MIN_RECEIVERS) continue;
    const { output } = await sdk.api.abi.multiCall({
      chain: CHAIN,
      block: Number(receipts[0].blockNumber) - 1,
      abi: 'erc20:balanceOf',
      calls: receipts.map(({ args }) => ({ target: GLDY, params: [args.to] })),
    });
    const share = payoutShare(
      receipts.map(({ args }, i) => ({
        amount: Number(args.value),
        before: Number(output[i].output),
      }))
    );
    if (share !== null) return share;
  }
  return null;
};

// 45 days of Base are too many blocks to read all logs in the time an adapter has.
// The supply changes a few times a month, so each change is found by halving, newest
// first, and only the logs around it are read.
const lastPayoutShare = async (head, first, supplyNow) => {
  let end = head;
  let supply = supplyNow;
  while ((await supplyAt(first)) !== supply) {
    let start = first;
    while (end - start > LOG_BLOCK_RANGE) {
      const half = Math.floor((start + end) / 2);
      if ((await supplyAt(half)) === supply) end = half;
      else start = half;
    }
    const share = await findPayoutShare(start + 1, end);
    if (share !== null) return share;
    end = start;
    supply = await supplyAt(start);
  }
  throw new Error(`streamex: no payout in ${LOOKBACK_DAYS} days`);
};

// The gold is leased out and the income is paid once a month as new GLDY, so the
// yield is in gold.
const apy = async () => {
  const now = Math.floor(Date.now() / 1000);
  const [[head, first], { pricesByAddress }] = await Promise.all([
    utils.getBlocksByTime([now, now - LOOKBACK_DAYS * DAY], CHAIN),
    utils.getPrices([GLDY], CHAIN),
  ]);
  const supply = await supplyAt(head);
  const share = await lastPayoutShare(head, first, supply);

  return [
    {
      pool: `${GLDY}-${CHAIN}`,
      chain: utils.formatChain(CHAIN),
      project: 'streamex',
      symbol: 'GLDY',
      poolMeta: 'Yield in gold',
      tvlUsd: (supply / 1e18) * pricesByAddress[GLDY],
      apyBase: ((1 + share) ** PAYOUTS_PER_YEAR - 1) * 100,
      underlyingTokens: [GLDY],
    },
  ].filter(utils.keepFinite);
};

module.exports = {
  protocolId: '9766',
  timetravel: false,
  apy,
  url: 'https://www.streamex.com',
};
