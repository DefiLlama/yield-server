const sdk = require('@defillama/sdk');
const utils = require('../utils');

// Fountain (fURM) -- yield vault of URM, the CDP stablecoin on Base.
// tvlUsd    = URM owed to fURM holders x URM price
// apyBase   = realized 24h APY from fURM share-price growth (compounded)
// apyBase7d = realized 7-day APY (longest available window while younger)
// poolMeta  = live withdraw fee, read from the vault at the same block

const CHAIN = 'base';
const FURM = '0x95fa3FA511Ef8DD9e48453eaE76b241D1c1AC651';
const URM = '0xf0e3349f00972475a5d16721796091aa3b997837';
const URM_ORACLE = '0xa51E78A5B3380516f9CF2c910641703d5c2e45A1';
const POOL_URL = 'https://ultraroundmoney.com/urm/fountain';

const ONE = '1000000000000000000';
const DAY = 86400;
const LOOKBACK_DAYS = [7, 6, 5, 4, 3, 2, 1];

const abi = {
  totalAssets: 'function totalAssets() view returns (uint256)',
  convertToAssets: 'function convertToAssets(uint256 shares) view returns (uint256)',
  previewRedeem: 'function previewRedeem(uint256 shares) view returns (uint256)',
  twap: 'function getUrmTwapUsdcPrice(uint256 amount, uint32 secondsAgo) view returns (uint256)',
};

// URM price: the URM/USDC Uniswap V3 TWAP from UrmOracle (USDC, 6 dec, per
// 1 URM). The coins API is only a fallback, and only if its price is plausible
// for a dollar stablecoin, so a bad coins price can't zero out tvlUsd.
async function urmPrice() {
  for (const secondsAgo of [1800, 60]) {
    try {
      const { output } = await sdk.api.abi.call({
        target: URM_ORACLE, abi: abi.twap, params: [ONE, secondsAgo], chain: CHAIN,
      });
      if (Number(output) > 0) return Number(output) / 1e6;
    } catch (e) {}
  }
  const key = `${CHAIN}:${URM}`;
  const { coins } = await utils.getData(utils.proUrl(`https://coins.llama.fi/prices/current/${key}`));
  const price = coins?.[key]?.price;
  if (price > 0.5 && price < 1.5) return price;
  throw new Error(`no usable URM price (coins: ${price})`);
}

// convertToAssets(1 fURM) at a block (latest if omitted). Read errors throw
// rather than being mistaken for missing history. Returned as a BigInt string
// so the fee math below stays exact.
async function sharePriceRaw(block) {
  const { output } = await sdk.api.abi.call({
    target: FURM, abi: abi.convertToAssets, params: [ONE], chain: CHAIN,
    ...(block ? { block } : {}),
  });
  if (!(BigInt(output) > 0n)) throw new Error(`invalid fURM share price at block ${block ?? 'latest'}`);
  return output;
}
const sharePrice = async (block) => Number(await sharePriceRaw(block));

// Live withdraw fee in %, from the vault itself: previewRedeem is
// convertToAssets minus the withdraw fee, so the label never goes stale.
// Read at the same block as the share price. The fee is label metadata only,
// so a failed read returns null (unknown) instead of failing the whole pool.
async function withdrawFeePct(grossRaw, block) {
  try {
    const { output: net } = await sdk.api.abi.call({
      target: FURM, abi: abi.previewRedeem, params: [ONE], chain: CHAIN, block,
    });
    const gross = BigInt(grossRaw);
    const ppm = ((gross - BigInt(net)) * 1000000n) / gross; // parts per million
    return Number((Number(ppm) / 10000).toFixed(2));
  } catch (e) {
    return null;
  }
}

function feeLabel(fee) {
  if (fee === null) return 'Fountain, withdraw fee applies'; // read failed
  if (fee > 0) return `Fountain, ${fee}% withdraw fee`;
  return 'Fountain'; // no fee (e.g. vault closed)
}

// True once the vault contract exists at `block`. This is the only case that
// falls back to a shorter window; any other failure throws.
async function deployedAt(block) {
  const code = await sdk.getProvider(CHAIN).getCode(FURM, block);
  return typeof code === 'string' && code !== '0x';
}

// One block lookup, retried, since the lookup API can return transient errors.
// A missing or invalid height after retries throws; it never falls back to latest.
async function blockAt(timestamp) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const [height] = await utils.getBlocksByTime([timestamp], CHAIN);
      if (Number.isInteger(height) && height > 0) return height;
    } catch (e) {}
    if (attempt < 3) await new Promise((r) => setTimeout(r, 1000 * attempt));
  }
  throw new Error(`block lookup failed for timestamp ${timestamp}`);
}

// Compounded APY from share-price growth over `days`; null if the vault did
// not exist yet at that point. Share price can dip (a CDP debt drop reprices
// pending interest), and yield-server drops pools with apy < 0, so a
// non-positive change reports 0.
async function apyOver(days, ppsNow) {
  const block = await blockAt(Math.floor(Date.now() / 1000) - days * DAY);
  if (!(await deployedAt(block))) return null;
  const ppsThen = await sharePrice(block);
  if (ppsNow <= ppsThen) return 0;
  return ((ppsNow / ppsThen) ** (365 / days) - 1) * 100;
}

// 7-day APY, or the longest window available while the vault is younger.
async function apy7d(ppsNow) {
  for (const days of LOOKBACK_DAYS) {
    const apy = await apyOver(days, ppsNow);
    if (apy !== null) return apy;
  }
  return 0; // under 1 day of history
}

const getApy = async () => {
  // Pin every "current" read to one block, a few blocks behind the tip so a
  // lagging RPC node can still serve it.
  const { number: latest } = await sdk.api.util.getLatestBlock(CHAIN);
  const block = latest - 5;

  const [{ output: owed }, { output: held }] = await Promise.all([
    sdk.api.abi.call({ target: FURM, abi: abi.totalAssets, chain: CHAIN, block }),
    sdk.api.abi.call({ target: URM, abi: 'erc20:balanceOf', params: [FURM], chain: CHAIN, block }),
  ]);
  // owed to holders, capped by URM held (equal whenever the vault is funded)
  const deposits = BigInt(owed) < BigInt(held) ? owed : held;
  const tvlUsd = (Number(deposits) / 1e18) * (await urmPrice());

  const ppsRaw = await sharePriceRaw(block);
  const ppsNow = Number(ppsRaw);
  const fee = await withdrawFeePct(ppsRaw, block);

  return [
    {
      pool: `${FURM}-${CHAIN}`.toLowerCase(),
      chain: utils.formatChain(CHAIN),
      project: 'urm',
      symbol: 'fURM',
      tvlUsd,
      apyBase: (await apyOver(1, ppsNow)) ?? 0,
      apyBase7d: await apy7d(ppsNow),
      underlyingTokens: [URM],
      token: FURM,
      pricePerShare: ppsNow / 1e18,
      poolMeta: feeLabel(fee),
      url: POOL_URL,
    },
  ];
};

module.exports = {
  protocolId: '9189',
  timetravel: false,
  apy: getApy,
  url: POOL_URL,
};