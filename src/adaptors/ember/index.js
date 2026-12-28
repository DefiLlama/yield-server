const sdk = require('@defillama/sdk');
const axios = require('axios');
const utils = require('../utils');

const PROJECT = 'ember';
const BASE_URL = 'https://ember.so/';
const EARN_URL = 'https://ember.so/earn';
const VAULTS_URL = 'https://vaults.api.prod.ember.so/api/v2/vaults';

const poolUrl = (receiptSymbol) =>
  receiptSymbol ? `${EARN_URL}/${receiptSymbol}` : BASE_URL;

const E9 = 1e9;
const DAY_SECONDS = 24 * 60 * 60;
const LOOKBACK_SECONDS = 30 * DAY_SECONDS;
// The slowest vault updates its share price about once a quarter; one silent for longer has stopped.
const STOPPED_VAULT_SECONDS = 100 * DAY_SECONDS;
const RATE_READ_ATTEMPTS = 3;
const MIN_TVL_USD = 10_000;
const ONE_SHARE_E18 = (10n ** 18n).toString();

const CHAIN_DISPLAY = {
  ethereum: 'Ethereum',
  monad: 'Monad',
  sui: 'Sui',
};

const BLACKLISTED_VAULTS = new Set([
  '0xb3ccbc12cd633d3a8da0cf97a4d89f771a9bd8c0cd8ce321de13edc11cfb3e1c',
]);

const TOTAL_ASSETS_ABI = 'uint256:totalAssets';
const CONVERT_TO_ASSETS_ABI =
  'function convertToAssets(uint256) view returns (uint256)';

// Shares per asset (1e18 scale) and the time of its last update in ms.
const RATE_ABI =
  'function rate() view returns (uint256 value, uint256 maxChange, uint256 interval, uint256 lastUpdatedAt)';

const toNum = (v) => {
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const sharePriceApy = (now, past, days) => {
  const n = Number(now);
  const p = Number(past);
  if (!Number.isFinite(n) || !Number.isFinite(p) || n <= 0 || p <= 0) {
    return null;
  }
  return (n / p) ** (365 / days) * 100 - 100;
};

const readRate = async (target, chain, block) => {
  for (let attempt = 1; ; attempt++) {
    try {
      return (await sdk.api.abi.call({ target, chain, abi: RATE_ABI, block }))
        .output;
    } catch (err) {
      if (attempt === RATE_READ_ATTEMPTS) throw err;
    }
  }
};

const createdAt = (vault) => toNum(vault.createdAt) / 1000;
const isYoung = (vault) =>
  Date.now() / 1000 - createdAt(vault) < LOOKBACK_SECONDS;

// Some vaults update their share price only every few weeks or months, so growth
// is measured from the last update at least 30 days before the newest one, up to
// now: the yield falls while a vault is idle.
const sinceUpdateApy = async (vault, target, chain, latestRate) => {
  const latest = latestRate ?? (await readRate(target, chain));
  const updatedAt = toNum(latest.lastUpdatedAt) / 1000;
  const now = Date.now() / 1000;
  if (now - updatedAt > STOPPED_VAULT_SECONDS) return 0;
  const start = Math.max(
    updatedAt - LOOKBACK_SECONDS,
    createdAt(vault) + DAY_SECONDS
  );
  const [block] = await utils.getBlocksByTime([Math.floor(start)], chain);
  const past = await readRate(target, chain, block);
  const days = (now - toNum(past.lastUpdatedAt) / 1000) / DAY_SECONDS;
  return sharePriceApy(past.value, latest.value, days);
};

const apiApy = (vault) => {
  const reported = vault.reportedApy || {};
  const avg7d = (vault.apyAverages && vault.apyAverages['7d']) || {};
  const live = toNum(reported.reportedApyE9);
  const past = toNum(avg7d.reportedApyE9);
  return ((live > 0 ? live : past) / E9) * 100;
};

const apiRewardApy = (vault) =>
  (toNum(vault.reportedApy?.rewardApyE9) / E9) * 100;

const rewardTokenAddresses = (vault, apyReward) => {
  if (!(apyReward > 0)) return undefined;
  const rewards = Array.isArray(vault.rewards) ? vault.rewards : [];
  const addrs = rewards
    .map((r) => r?.address)
    .filter((a) => typeof a === 'string' && a.length > 0);
  return addrs.length ? addrs : undefined;
};

const collectVaultEntries = (vaults, chainKey) => {
  const out = [];
  for (const vault of vaults) {
    const details = vault.detailsByChain?.[chainKey];
    if (!details?.address) continue;
    if (BLACKLISTED_VAULTS.has(details.address.toLowerCase())) continue;
    const base = details.baseDepositCoin;
    if (!base?.address) continue;
    out.push({ vault, details, base });
  }
  return out;
};

const buildEvmPools = async (vaults, chainKey) => {
  const display = CHAIN_DISPLAY[chainKey];
  const entries = collectVaultEntries(vaults, chainKey);
  if (entries.length === 0) return [];

  const targets = entries.map((e) => ({ target: e.details.address }));
  const shareCalls = entries.map((e) => ({
    target: e.details.address,
    params: [ONE_SHARE_E18],
  }));

  const [totalAssetsRes, shareNowRes, rateRes] = await Promise.all([
    sdk.api.abi.multiCall({
      calls: targets,
      chain: chainKey,
      abi: TOTAL_ASSETS_ABI,
      permitFailure: true,
    }),
    sdk.api.abi.multiCall({
      calls: shareCalls,
      chain: chainKey,
      abi: CONVERT_TO_ASSETS_ABI,
      permitFailure: true,
    }),
    sdk.api.abi.multiCall({
      calls: targets,
      chain: chainKey,
      abi: RATE_ABI,
      permitFailure: true,
    }),
  ]);

  const uniqueBaseAddrs = [
    ...new Set(entries.map((e) => e.base.address.toLowerCase())),
  ];
  const { pricesByAddress } = await utils.getPrices(
    uniqueBaseAddrs,
    chainKey
  );

  const pools = [];
  for (let i = 0; i < entries.length; i++) {
    const { vault, details, base } = entries[i];
    const totalRaw = Number(totalAssetsRes.output[i]?.output || 0);
    if (totalRaw <= 0) continue;

    const baseAddr = base.address.toLowerCase();
    const price = pricesByAddress[baseAddr];
    if (!price) continue;

    const decimals = Number(base.decimals ?? 18);
    const tvlUsd = (totalRaw / 10 ** decimals) * price;
    if (tvlUsd < MIN_TVL_USD) continue;

    // Ember's own rate only stands in for a vault too young to measure. A vault
    // that cannot be read is left out, so its last good value stands.
    const apyBase = isYoung(vault)
      ? apiApy(vault)
      : await sinceUpdateApy(
          vault,
          details.address,
          chainKey,
          rateRes.output[i]?.output
        ).catch((err) => {
          console.error(`ember: ${vault.name} skipped:`, err.message);
          return null;
        });
    if (apyBase === null) continue;
    const apyReward = apiRewardApy(vault);
    const rewardTokens = rewardTokenAddresses(vault, apyReward);

    const shareDec = Number(details.receiptCoin?.decimals ?? decimals);
    const shareNowRaw = Number(shareNowRes.output[i]?.output);
    const pricePerShare =
      Number.isFinite(shareNowRaw) && shareNowRaw > 0
        ? (shareNowRaw * 10 ** shareDec) / (1e18 * 10 ** decimals)
        : undefined;

    pools.push({
      pool: `${details.address.toLowerCase()}-${chainKey}`,
      chain: display,
      project: PROJECT,
      symbol: base.symbol || 'UNKNOWN',
      tvlUsd,
      apyBase,
      ...(apyReward > 0 && { apyReward }),
      ...(pricePerShare && { pricePerShare }),
      underlyingTokens: [baseAddr],
      ...(rewardTokens && { rewardTokens }),
      poolMeta: vault.name,
      url: poolUrl(details.receiptCoin?.symbol),
    });
  }
  return pools;
};

const fetchSuiPrices = async (addresses) => {
  if (addresses.length === 0) return {};
  const keys = addresses.map((a) => `sui:${a}`).join(',');
  const data = await utils.getPriceApiData(`/prices/current/${keys}`);
  const coins = data?.coins || {};
  const out = {};
  for (const [key, value] of Object.entries(coins)) {
    const addr = key.slice('sui:'.length).toLowerCase();
    out[addr] = value.price;
  }
  return out;
};

// Sui vault objects store rate = receipt shares per deposit unit (1e9 scale),
// so the share price is 1e9 / rate and its growth is rateThen / rateNow.
const suiRates = async (addresses, atCheckpoint) =>
  (await utils.suiObjectFields(addresses, atCheckpoint)).map((fields) =>
    toNum(fields?.rate?.value)
  );

const buildSuiPools = async (vaults, chainKey) => {
  const display = CHAIN_DISPLAY[chainKey];
  const entries = collectVaultEntries(vaults, chainKey)
    .map((e) => ({ ...e, totalRaw: toNum(e.details.totalDeposits) }))
    .filter((e) => e.totalRaw > 0);
  if (entries.length === 0) return [];

  const uniqueBaseAddrs = [...new Set(entries.map((e) => e.base.address))];
  const vaultAddrs = entries.map((e) => e.details.address);
  // If the reads fail, only the vaults too young to measure keep a yield.
  const readRates = async () => {
    // Some vaults step their rate every few days; a longer window reduces step-count swings.
    const checkpoint = await utils.suiCheckpointNear(
      Date.now() - LOOKBACK_SECONDS * 1000
    );
    const [now, past] = await Promise.all([
      suiRates(vaultAddrs),
      suiRates(vaultAddrs, checkpoint.sequenceNumber),
    ]);
    const days = (Date.now() - Date.parse(checkpoint.timestamp)) / 86400000;
    return { now, past, days };
  };
  const [prices, rates] = await Promise.all([
    fetchSuiPrices(uniqueBaseAddrs),
    readRates().catch((err) => {
      console.error('ember: sui vault rates unavailable:', err.message);
      return { now: [], past: [], days: 0 };
    }),
  ]);

  const pools = [];
  for (let i = 0; i < entries.length; i++) {
    const { vault, details, base, totalRaw } = entries[i];
    const price = prices[base.address.toLowerCase()];
    if (!price) continue;

    const decimals = Number(base.decimals ?? 9);
    const tvlUsd = (totalRaw / 10 ** decimals) * price;
    if (tvlUsd < MIN_TVL_USD) continue;

    const rateNow = rates.now[i];
    const onChainApy =
      rates.days >= 1
        ? sharePriceApy(rates.past[i], rateNow, rates.days)
        : null;
    const apyBase = onChainApy ?? (isYoung(vault) ? apiApy(vault) : null);
    if (apyBase === null) continue;
    const apyReward = apiRewardApy(vault);
    const rewardTokens = rewardTokenAddresses(vault, apyReward);
    pools.push({
      pool: details.address,
      chain: display,
      project: PROJECT,
      symbol: base.symbol || 'UNKNOWN',
      tvlUsd,
      apyBase,
      ...(apyReward > 0 && { apyReward }),
      ...(rateNow > 0 && { pricePerShare: E9 / rateNow }),
      underlyingTokens: [base.address],
      ...(rewardTokens && { rewardTokens }),
      poolMeta: vault.name,
      url: poolUrl(details.receiptCoin?.symbol),
    });
  }
  return pools;
};

const apy = async () => {
  let vaults;
  try {
    ({ data: vaults } = await axios.get(VAULTS_URL));
  } catch (err) {
    console.error(`ember: failed to fetch ${VAULTS_URL}:`, err.message);
    throw err;
  }

  const [evmPools, monadPools, suiPools] = await Promise.all([
    buildEvmPools(vaults, 'ethereum'),
    buildEvmPools(vaults, 'monad'),
    buildSuiPools(vaults, 'sui'),
  ]);

  return [...evmPools, ...monadPools, ...suiPools]
    .filter((p) => utils.keepFinite(p))
    .sort((a, b) => b.tvlUsd - a.tvlUsd);
};

module.exports = {
  protocolId: '6741',
  timetravel: false,
  apy,
  url: BASE_URL,
};
