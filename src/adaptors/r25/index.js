const sdk = require('@defillama/sdk');
const utils = require('../utils');

const RCUSDP =
  '0x4dea4916aa61f522aca69c4e7265b8e3bdd65d3947f4fb9aaa6d87e0dfac35fd::rcusdp::RCUSDP';
const RCUSD =
  '0x4dea4916aa61f522aca69c4e7265b8e3bdd65d3947f4fb9aaa6d87e0dfac35fd::rcusd::RCUSD';
const KEY = `sui:${RCUSDP}`;
const UNDERLYING_KEY = `sui:${RCUSD}`;
const PRICE_KEYS = `${KEY},${UNDERLYING_KEY}`;
const DAY = 24 * 60 * 60;
const APY_LOOKBACK_DAYS = 30;

const PHAROS_USDC = '0xc879c018db60520f4355c26ed1a6d572cdac1815';
const USDC_UNIT = 1e6;
const CONVERT_TO_ASSETS =
  'function convertToAssets(uint256) view returns (uint256)';
// the four Earn vaults the R25 app lists, and the quarterly vRPC vault, most of whose shares sit in the escrows of the first two
// `share` is set where the vault keeps its share token in a separate contract
// `escrow` is set where the vault keeps its assets in an escrow, which can hold shares of the other vaults
// `mostlyEscrowed` is set where a pool without the escrow subtraction would count most of its TVL twice, so it is dropped then
const PHAROS_VAULTS = [
  {
    vault: '0xd0428799fbc35557834d33121ba4472692c8908a',
    share: '0xec47e6f3ef1e7bc8e00f670ac3d5016798fe44d0',
    escrow: true,
    symbol: 'APC3M',
    poolMeta: 'Axil Prime 3M, 92-day lock-up',
    frozen: true, // app, 2026-12-12: deposit window is closed
  },
  {
    vault: '0x921974d7b1a2dbaccaf5ba893a3a1500638cea6b',
    share: '0x13282289b8b241cf16eb5b8bad401c7c2fdab0f8',
    escrow: true,
    symbol: 'APT',
    poolMeta: 'Axil Pot',
  },
  {
    vault: '0xee26bb0989691735c997dfdc49a4a607f75e190b',
    symbol: 'VRPCS',
    poolMeta: 'Axil Consumer Credit 6M, 184-day lock-up',
  },
  {
    vault: '0x1c2bc8b553d9a7e61f7531a3a4bf2162f4569268',
    symbol: 'VRPCW',
    poolMeta: 'Axil Consumer Credit 1D, 1-day lock-up',
    frozen: true, // app, 2026-12-12: no new deposits since 2026-09-30
  },
  {
    vault: '0x94f7ebc6ae0819a4b4e231ae6ddaaf9bfd2a1a86',
    symbol: 'VRPCQ',
    poolMeta: 'VRPC Quarterly',
    mostlyEscrowed: true,
  },
];

const poolsFunction = async () => {
  const now = Math.floor(Date.now() / 1000);
  const past = now - APY_LOOKBACK_DAYS * DAY;

  const [{ supply, decimals }, current, historical] = await Promise.all([
    utils.suiCoinSupply(RCUSDP),
    utils.getPriceApiData(`/prices/current/${PRICE_KEYS}`),
    utils.getPriceApiData(
      `/chart/${PRICE_KEYS}?start=${past}&span=${APY_LOOKBACK_DAYS}&period=1d`
    ),
  ]);

  const share = current.coins?.[KEY];
  const underlying = current.coins?.[UNDERLYING_KEY];
  const isPrice = (price) => Number.isFinite(price) && price > 0;
  if (!isPrice(share?.price) || !isPrice(underlying?.price)) {
    throw new Error('r25: missing or invalid current rcUSDp/rcUSD prices');
  }
  if (
    !Number.isFinite(share.timestamp) ||
    share.timestamp !== underlying.timestamp
  ) {
    throw new Error('r25: missing or mismatched current price timestamps');
  }

  const pricePerShare = share.price / underlying.price;
  const tvlUsd = (Number(supply) / 10 ** decimals) * share.price;
  const underlyingHistory = new Map(
    (historical.coins?.[UNDERLYING_KEY]?.prices || [])
      .filter((point) => isPrice(point.price))
      .map((point) => [point.timestamp, point.price])
  );
  // Use the oldest valid pair in the window, matching the exact pricing timestamp.
  const first = (historical.coins?.[KEY]?.prices || [])
    .filter(
      (point) =>
        isPrice(point.price) &&
        point.timestamp >= past &&
        point.timestamp <= share.timestamp - DAY &&
        underlyingHistory.has(point.timestamp)
    )
    .sort((a, b) => a.timestamp - b.timestamp)[0];
  if (!first) {
    throw new Error(
      'r25: no valid rcUSDp/rcUSD history pair in the APY window'
    );
  }
  const elapsedDays = (share.timestamp - first.timestamp) / DAY;
  const pastRate = first.price / underlyingHistory.get(first.timestamp);
  // Both USD prices include the same USDC quote; dividing cancels its movement.
  const apyBase = ((pricePerShare / pastRate) ** (365 / elapsedDays) - 1) * 100;

  return [
    {
      pool: `${RCUSDP}-sui`.toLowerCase(),
      chain: utils.formatChain('sui'),
      project: 'r25',
      symbol: 'rcUSDp',
      tvlUsd,
      apyBase,
      pricePerShare,
      underlyingTokens: [RCUSD],
      url: 'https://app.r25.xyz/staking/rcusdp',
    },
  ];
};

const pharosVault = async (v, api, pastBlock, usdcPrice) => {
  const token = v.share || v.vault;
  const decimals = await api.call({ target: token, abi: 'erc20:decimals' });
  // assets for one whole share, now and APY_LOOKBACK_DAYS ago, as the app's 30D APY
  const shareCall = {
    target: v.vault,
    abi: CONVERT_TO_ASSETS,
    params: [(10n ** BigInt(decimals)).toString()],
  };
  const [totalAssets, rateNow, ratePast] = await Promise.all([
    api.call({ target: v.vault, abi: 'uint256:totalAssets' }),
    api.call(shareCall),
    new sdk.ChainApi({ chain: 'pharos', block: pastBlock }).call(shareCall),
  ]);
  const rate = rateNow / USDC_UNIT;
  const pastRate = ratePast / USDC_UNIT;
  if (!(rate > 0) || !(pastRate > 0))
    throw new Error(`bad share price: ${rateNow} ${ratePast}`);
  return {
    pool: `${token}-pharos`,
    chain: utils.formatChain('pharos'),
    project: 'r25',
    symbol: 'USDC',
    tvlUsd: (totalAssets / USDC_UNIT) * usdcPrice,
    apyBase: ((rate / pastRate) ** (365 / APY_LOOKBACK_DAYS) - 1) * 100,
    pricePerShare: rate,
    underlyingTokens: [PHAROS_USDC],
    token,
    poolMeta: v.poolMeta,
    ...(v.frozen && { frozen: true }),
    url: `https://app.r25.xyz/vaults/${v.symbol}`,
  };
};

// assets of the vRPC shares held by the escrows of the vaults that were read, per vault; those are already in the escrow vault's TVL. null where a read failed
const escrowHeldAssets = async (api, pools) => {
  const escrows = await api.multiCall({
    abi: 'address:escrow',
    calls: PHAROS_VAULTS.filter((v, i) => v.escrow && pools[i]).map(
      (v) => v.vault
    ),
  });
  return Promise.all(
    PHAROS_VAULTS.map(async (v, i) => {
      if (!pools[i] || v.escrow) return 0;
      try {
        const held = await api.multiCall({
          abi: 'erc20:balanceOf',
          calls: escrows.map((owner) => ({ target: v.vault, params: owner })),
        });
        const shares = held.reduce((sum, balance) => sum + BigInt(balance), 0n);
        if (shares === 0n) return 0;
        return await api.call({
          target: v.vault,
          abi: CONVERT_TO_ASSETS,
          params: [shares.toString()],
        });
      } catch (e) {
        console.error(
          `r25: escrow shares of ${v.symbol} not subtracted: ${e.message}`
        );
        return null;
      }
    })
  );
};

const pharosPools = async () => {
  const now = Math.floor(Date.now() / 1000);
  // one block for every current read: the escrow balances below must match the totalAssets they are part of
  const api = new sdk.ChainApi({ chain: 'pharos' });
  const [[pastBlock], prices] = await Promise.all([
    utils.getBlocksByTime([now - APY_LOOKBACK_DAYS * DAY], 'pharos'),
    utils.getPriceApiCoins([`pharos:${PHAROS_USDC}`]),
    api.getBlock(),
  ]);
  if (!(pastBlock > 0)) throw new Error('no block for the APY window');
  const usdcPrice = prices[`pharos:${PHAROS_USDC}`]?.price;
  if (!(usdcPrice > 0)) throw new Error('missing USDC price');
  const pools = await Promise.all(
    PHAROS_VAULTS.map((v) =>
      pharosVault(v, api, pastBlock, usdcPrice).catch((e) => {
        console.error(`r25: Pharos vault ${v.vault} skipped: ${e.message}`);
        return null;
      })
    )
  );
  if (!pools.some(Boolean)) throw new Error('no vault could be read');
  // a skipped vault's escrow shares stay in the vRPC pools; if the escrow reads fail, the pools are kept as read, except the mostly escrowed one
  const held = await escrowHeldAssets(api, pools).catch((e) => {
    console.error(`r25: escrow shares not subtracted: ${e.message}`);
    return PHAROS_VAULTS.map(() => null);
  });
  held.forEach((assets, i) => {
    if (assets > 0) pools[i].tvlUsd -= (assets / USDC_UNIT) * usdcPrice;
  });
  const kept = pools.filter(
    (p, i) => p && (held[i] !== null || !PHAROS_VAULTS[i].mostlyEscrowed)
  );
  if (!kept.length) throw new Error('no vault left without its escrow reads');
  return kept;
};

// each chain is read on its own; the run fails only when both do
const apy = async () => {
  const chains = { sui: poolsFunction, pharos: pharosPools };
  const names = Object.keys(chains);
  const results = await Promise.allSettled(
    Object.values(chains).map((read) => read())
  );
  results.forEach((r, i) => {
    if (r.status === 'rejected')
      console.error(`r25: ${names[i]} failed: ${r.reason?.message}`);
  });
  if (results.every((r) => r.status === 'rejected'))
    throw new Error('r25: all chains failed');
  return results.flatMap((r) => r.value ?? []).filter(utils.keepFinite);
};

module.exports = {
  protocolId: '7766',
  timetravel: false,
  apy,
  apyWindowDays: APY_LOOKBACK_DAYS,
  url: 'https://www.r25.xyz/',
};
