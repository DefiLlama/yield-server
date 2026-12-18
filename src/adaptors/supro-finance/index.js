const sdk = require('@defillama/sdk');
const axios = require('axios');
const utils = require('../utils');

const chain = 'bsc';
const vault = '0x2795f40bf9a20575125a8f42daa6461b4c0e5615';
const usdt = '0x55d398326f99059ff775485246999027b3197955';
const navUrl = 'https://api.suprofinance.xyz/api/public/nav-series?days=30';
const day = 86400;
const parsePps = (value) => (typeof value === 'string' ? Number(value) : value);

const observe = async (signal, checkDeadline) => {
  const key = `${chain}:${usdt}`;
  const [head, { data: prices }, { data: nav }] = await Promise.all([
    sdk.blocks.getLatestBlock(chain),
    axios.get(utils.proUrl(`/coins/prices/current/${key}`), { signal }),
    axios.get(navUrl, { signal }),
  ]);
  checkDeadline();
  if (!Number.isSafeInteger(head?.block) || head.block <= 0) return [];

  const withhold = (reason) => {
    console.warn(
      `supro-finance: no quote at BSC block ${head.block}: ${reason}`
    );
    return [];
  };

  // The published NAV window selects settled observations, not calendar
  // snapshots. Missing settlements can change the actual elapsed time.
  const w = nav?.window;
  if (w?.window_complete !== true) return withhold('incomplete NAV window');
  const start = Date.parse(w.anchor?.settled_at) / 1000;
  const end = Date.parse(w.end_settled_at) / 1000;
  const elapsed = end - start;
  const initial = parsePps(w.anchor?.pps);
  const latest = parsePps(nav.latest_pps);
  const price = prices?.coins?.[key]?.price;
  if (
    w.days !== 30 ||
    w.apy_basis !== 'window' ||
    w.anchor?.source !== 'settled_nav' ||
    elapsed !== Number(w.span_seconds) ||
    !(elapsed >= 28 * day && elapsed <= 35 * day)
  )
    return withhold('invalid NAV window or settlement interval');
  if (!(end <= head.timestamp && head.timestamp - end <= 3 * day))
    return withhold('stale or future NAV settlement');
  if (![initial, latest].every((x) => Number.isFinite(x) && x > 0))
    return withhold('invalid settled PPS');
  if (!Number.isFinite(price) || price <= 0)
    return withhold('missing or invalid USDT price');

  const api = new sdk.ChainApi({ chain, block: head.block });
  const call = (abi, params) => api.call({ target: vault, abi, params });
  const [assets, share, valid] = await Promise.all([
    call('uint256:totalAssets'),
    call('function convertToAssets(uint256) view returns (uint256)', [
      '1000000000000000000',
    ]),
    call('bool:isTotalAssetsValid'),
  ]);
  checkDeadline();

  // An invalid valuation says nothing about whether deposits are frozen.
  if (valid !== true) return withhold('isTotalAssetsValid() is not true');

  // Both supUSDT and the underlying BSC USDT have 18 decimals.
  const pricePerShare = Number(share) / 1e18;
  const tvlUsd = (Number(assets) / 1e18) * price;
  if (!Number.isFinite(tvlUsd) || tvlUsd <= 0)
    return withhold('invalid vault TVL');
  if (!(Math.abs(pricePerShare / latest - 1) < 1e-8))
    return withhold('on-chain PPS differs from settled PPS');

  // Net NAV includes any incentives already reflected in the share price.
  // Report one historical total; there is no separate reward stream to add.
  const rate =
    (Math.pow(pricePerShare / initial, (365 * day) / elapsed) - 1) * 100;
  if (!Number.isFinite(rate)) return withhold('non-finite annualized return');

  return [
    {
      pool: `${vault}-${chain}`,
      project: 'supro-finance',
      chain: utils.formatChain(chain),
      symbol: 'USDT',
      token: vault,
      underlyingTokens: [usdt],
      poolMeta: 'supUSDT (30d net NAV, last snapshot)',
      tvlUsd,
      pricePerShare,
      apy: rate,
    },
  ];
};

// Bound the entire observation, including SDK calls that cannot be cancelled.
const apy = async (options) => {
  const ms = Math.min(options?.timeoutMs ?? 15_000, 15_000);
  if (!(ms > 0)) throw new Error('Insufficient time for NAV observation');
  const controller = new AbortController();
  const deadline = performance.now() + ms;
  const expired = new Error('SUPRO observation timed out');
  const checkDeadline = () => {
    if (controller.signal.aborted || performance.now() >= deadline)
      throw expired;
  };
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(expired), ms);
  });
  try {
    return await Promise.race([
      observe(controller.signal, checkDeadline),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
};

module.exports = {
  protocolId: '9663',
  timetravel: false,
  apy,
  url: 'https://app.suprofinance.xyz/',
};
