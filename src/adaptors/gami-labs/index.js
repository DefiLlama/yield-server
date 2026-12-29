const sdk = require('@defillama/sdk');
const stellarSdk = require('@stellar/stellar-sdk');
const { getPriceApiUrl, formatChain, getPriceApiData } = require('../utils');

const VAULTS = [
  // ETHEREUM — Lagoon
  { sdkChain: 'ethereum', address: '0xdae854d0896ad2fee335689a3f7b4a95fd1a3e46', name: 'Gami USDC', url: 'https://gamilabs.io/vaults/1/0xdae854d0896ad2fee335689a3f7b4a95fd1a3e46' },
  { sdkChain: 'ethereum', address: '0x9ff1883ec71d6f6990cb50575cce8ee83f9b8fed', name: 'Gami USDC High Yield', url: 'https://gamilabs.io/vaults/1/0x9ff1883ec71d6f6990cb50575cce8ee83f9b8fed' },
  { sdkChain: 'ethereum', address: '0x33e1339567c183fbadcb43f72d11c47229d468ab', name: 'Gami Stake DAO USDC', url: 'https://gamilabs.io/vaults/1/0x33e1339567c183fbadcb43f72d11c47229d468ab' },
  { sdkChain: 'ethereum', address: '0x57e6824a8b15b709cefb4ccef644ba1349057e77', name: 'xBTCY', url: 'https://gamilabs.io/vaults/1/0x57e6824a8b15b709cefb4ccef644ba1349057e77' },
  { sdkChain: 'ethereum', address: '0x2a676c2744421b4fae65ce86b47adacb620047d4', name: 'Gami hemiBTC', url: 'https://gamilabs.io/vaults/1/0x2a676c2744421b4fae65ce86b47adacb620047d4' },
  { sdkChain: 'ethereum', address: '0x2031eceec018549a2c729cacd6c0bfc4be2524ed', name: 'Gami ETH', url: 'https://gamilabs.io/vaults/1/0x2031eceec018549a2c729cacd6c0bfc4be2524ed' },
  { sdkChain: 'ethereum', address: '0xfab0f56c28e3f874b15922b213e696f37b670916', name: 'Coinshift USPC Prime', url: 'https://gamilabs.io/vaults/1/0xfab0f56c28e3f874b15922b213e696f37b670916' },
  { sdkChain: 'ethereum', address: '0x09252d2c4afca9b1479efdd39faa53de9ff23114', name: 'Coinshift USPC High Yield', url: 'https://gamilabs.io/vaults/1/0x09252d2c4afca9b1479efdd39faa53de9ff23114' },
  // ETHEREUM — Gearbox
  { sdkChain: 'ethereum', address: '0x683faf5bafd88d4c383ccaf3d61c26af2e164409', name: 'Gami Gearbox WBTC', url: 'https://gamilabs.io/vaults/1/0x683faf5bafd88d4c383ccaf3d61c26af2e164409' },
  // ETHEREUM — Midas (turtlePST, co-curated with Turtle). Not ERC-4626: priced via its
  // getDataInBase18() data feed (USD per share, 1e18). See processMidas below.
  { sdkChain: 'ethereum', address: '0xc462f87f78abdd27b1e41c9ede862275d2c7f36b', name: 'turtlePST', url: 'https://gamilabs.io/vaults/1/0xc462f87f78abdd27b1e41c9ede862275d2c7f36b', isMidas: true, feed: '0xbd5BaeD1424EC9EF76b7924bFB9342078f5817E6', underlying: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' },
  // BASE — Spectra (TVL/APY sourced from the Spectra API by MetaVault address; the
  // on-chain wrapper's totalAssets() undercounts capital deployed into Spectra positions)
  { sdkChain: 'base', address: '0x776f95321a0285f8bcde149e3264d16dc08da69a', name: 'Gami Spectra USDC', url: 'https://gamilabs.io/vaults/8453/0x5e93e1193a5e297cba0856e9b3f22b6e05429b9a', isSpectra: true, spectraMetavault: '0x5e93e1193a5e297cba0856e9b3f22b6e05429b9a' },
  // FLARE — Spectra
  { sdkChain: 'flare', address: '0x6420a613e936602ca3f1ad5680b3f4d47d473bf1', name: 'Flare XRP Yield Prime', url: 'https://gamilabs.io/vaults/14/0x0c4f32c53d4b91a019c7c9d8da14af140295eef6', isSpectra: true, spectraMetavault: '0x0c4f32c53d4b91a019c7c9d8da14af140295eef6' },
  // HEMI — Lagoon
  { sdkChain: 'hemi', address: '0x1e32c96757c07775ca4fc796c4f4311722eaf35e', name: 'Hemi USDC', url: 'https://gamilabs.io/vaults/43111/0x1e32c96757c07775ca4fc796c4f4311722eaf35e' },
  // AVAX — Lagoon
  { sdkChain: 'avax', address: '0xb3a2bcb30c1460d88db18b42a29fae2399952874', name: 'USDC Avalanche Core', url: 'https://gamilabs.io/vaults/43114/0xb3a2bcb30c1460d88db18b42a29fae2399952874' },
  // AVAX — Silo Vaults V2
  // NOTE: Silo Vault V2 uses ERC-4626 with a decimal offset of 6 (inflation-attack mitigation
  // per Silo V2 design). Because of this offset, convertToAssets(10^shareDec) returns an
  // integer-rounded value (~1) that loses precision. We therefore compute APY from the
  // totalAssets/totalSupply raw ratio rather than convertToAssets — this is precise
  // regardless of decimal offset and works for all ERC-4626 vaults in this adapter.
  { sdkChain: 'avax', address: '0x1F0570a081FeE0e4dF6eAC470f9d2D53CDEDa1c5', name: 'Gami Silo USDC', url: 'https://gamilabs.io/vaults/43114/0x1F0570a081FeE0e4dF6eAC470f9d2D53CDEDa1c5' },
  { sdkChain: 'avax', address: '0x0F78Ea587D8E2950319e0b467c665bD2CB73051B', name: 'Gami Silo AVAX', url: 'https://gamilabs.io/vaults/43114/0x0F78Ea587D8E2950319e0b467c665bD2CB73051B' },
  // ROBINHOOD CHAIN — T3tris (migrated Gami WBTC vault; standard ERC-4626).
  // sdkChain 'robinhood' matches DefiLlama's chain id (formatChain -> 'Robinhood Chain').
  // Underlying WBTC on robinhood is not yet priced by the DefiLlama price API, so this
  // pool is omitted until a price is available (processChain drops entries with no price).
  { sdkChain: 'robinhood', address: '0xd5c6c79692715145098a65d1eb1f2a10c524f8e8', name: 'Gami WBTC', url: 'https://gamilabs.io/vaults/4663/0xd5c6c79692715145098a65d1eb1f2a10c524f8e8' },
];

const ABI = {
  asset: 'address:asset',
  totalAssets: 'uint256:totalAssets',
  totalSupply: 'uint256:totalSupply',
  decimals: 'uint8:decimals',
  symbol: 'string:symbol',
  convertToAssets: 'function convertToAssets(uint256 shares) view returns (uint256)',
  getDataInBase18: 'uint256:getDataInBase18',
};

const ONE_DAY = 86400;
const ONE_WEEK = 86400 * 7;
const THIRTY_DAYS = 86400 * 30;

// Spectra MetaVaults: their official API is the source of truth for TVL and APY.
const SPECTRA_SLUG = { base: 'base', flare: 'flare' };
const spectraApiUrl = (slug) =>
  `https://api.spectra.finance/v1/${slug}/metavaults?source=defillama`;
// The pools endpoint carries reward-token addresses; the metavaults endpoint only
// exposes reward APYs keyed by symbol, so we join the two to recover the addresses.
const spectraPoolsUrl = (slug) =>
  `https://api.spectra.finance/v1/${slug}/pools?source=defillama`;

// Recursively collect every reward-token symbol -> address mapping found under any
// `rewardTokens` object in the Spectra pools response.
function collectRewardAddrs(node, out) {
  if (Array.isArray(node)) {
    for (const item of node) collectRewardAddrs(item, out);
  } else if (node && typeof node === 'object') {
    for (const [key, val] of Object.entries(node)) {
      if (key === 'rewardTokens' && val && typeof val === 'object') {
        for (const [sym, tok] of Object.entries(val)) {
          if (tok?.address) out[sym.toLowerCase()] = tok.address.toLowerCase();
        }
      }
      collectRewardAddrs(val, out);
    }
  }
}

// Stellar (Soroban) Upshift vaults curated by Gami Labs. The August Digital API serves
// TVL (USD), historical share-price APY, and campaign top-up APY for these vaults.
const AUGUST_API =
  'https://api.augustdigital.io/api/v1/tokenized_vault?status=active&load_subaccounts=false&load_snapshots=false';
const STELLAR_VAULT_ADDRESSES = [
  'CCL3WITWFFXIHV2I52ECV5DPIEOFSTU3PBPR53ILPLF2IP5KHECXRUTY', // Gami earnUSDC
  'CC6TRAPQD3NK7THUKWPV5SL2JHKQGNXZVB6S6MVYFSLRWAKEFUWZKZ7J', // Gami earnXLM
];
const SOROBAN_RPC_URL = 'https://soroban-rpc.creit.tech/';
// Deterministic, unfunded account used only to simulate read-only Soroban calls.
const SOROBAN_READ_ACCOUNT = stellarSdk.StrKey.encodeEd25519PublicKey(Buffer.alloc(32));

// Simulate a read-only Soroban contract call and return its decoded return value.
async function sorobanRead(server, contractId, method) {
  const account = new stellarSdk.Account(SOROBAN_READ_ACCOUNT, '0');
  const tx = new stellarSdk.TransactionBuilder(account, {
    fee: stellarSdk.BASE_FEE,
    networkPassphrase: stellarSdk.Networks.PUBLIC,
  })
    .addOperation(new stellarSdk.Contract(contractId).call(method))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (stellarSdk.rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  return stellarSdk.scValToNative(sim.result.retval);
}

// Assets-per-share for an OZ FungibleVault, normalising the share/asset decimals offset
// (these vaults use a 6-decimal offset for inflation-attack mitigation, like Silo V2).
async function stellarPricePerShare(server, contractId, assetDecimals) {
  const [totalAssets, totalSupply, shareDecimals] = await Promise.all([
    sorobanRead(server, contractId, 'total_assets'),
    sorobanRead(server, contractId, 'total_supply'),
    sorobanRead(server, contractId, 'decimals'),
  ]);
  if (BigInt(totalSupply) <= 0n) return undefined;
  const SCALE = 10n ** 18n;
  const offset = Number(shareDecimals) - assetDecimals; // shares carry `offset` extra decimals
  const num = BigInt(totalAssets) * SCALE * (offset >= 0 ? 10n ** BigInt(offset) : 1n);
  const den = BigInt(totalSupply) * (offset < 0 ? 10n ** BigInt(-offset) : 1n);
  return Number(num / den) / 1e18;
}

async function fetchJson(url, opts) {
  const r = await fetch(url, opts);
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.json();
}

async function multi(chain, abi, calls, block) {
  const params = { chain, abi, calls, permitFailure: true };
  if (block) params.block = block;
  const res = await sdk.api.abi.multiCall(params);
  return res.output.map(r => r.output);
}

function ppsRatio(ta, ts) {
  if (ta == null || ts == null) return null;
  const taNum = Number(ta);
  const tsNum = Number(ts);
  if (tsNum === 0 || !isFinite(taNum) || !isFinite(tsNum)) return null;
  return taNum / tsNum;
}

function annualizedApy(ppsNow, ppsPast, days) {
  if (!ppsNow || !ppsPast || ppsPast <= 0 || ppsNow <= ppsPast) return 0;
  return (Math.pow(ppsNow / ppsPast, 365 / days) - 1) * 100;
}

async function processChain(sdkChain, vaults) {
  const targets = vaults.map(v => ({ target: v.address }));

  const [assets, shareDecimals, totalAssetsArr, totalSupplyArr, shareSymbols] = await Promise.all([
    multi(sdkChain, ABI.asset, targets),
    multi(sdkChain, ABI.decimals, targets),
    multi(sdkChain, ABI.totalAssets, targets),
    multi(sdkChain, ABI.totalSupply, targets),
    multi(sdkChain, ABI.symbol, targets),
  ]);

  const assetTargets = assets.map(a => ({
    target: a || '0x0000000000000000000000000000000000000000',
  }));
  const underlyingDecimals = await multi(sdkChain, ABI.decimals, assetTargets);

  const ppsCalls = vaults.map((v, i) => ({
    target: v.address,
    params: [shareDecimals[i] != null ? (10n ** BigInt(shareDecimals[i])).toString() : '0'],
  }));
  const ppsRaw = await multi(sdkChain, ABI.convertToAssets, ppsCalls);

  const now = Math.floor(Date.now() / 1000);
  let taHist1d = vaults.map(() => null);
  let tsHist1d = vaults.map(() => null);
  let taHist7d = vaults.map(() => null);
  let tsHist7d = vaults.map(() => null);
  let taHist30d = vaults.map(() => null);
  let tsHist30d = vaults.map(() => null);

  try {
    const [b1Resp, b7Resp, b30Resp] = await Promise.all([
      getPriceApiData(`/block/${sdkChain}/${now - ONE_DAY}`),
      getPriceApiData(`/block/${sdkChain}/${now - ONE_WEEK}`),
      getPriceApiData(`/block/${sdkChain}/${now - THIRTY_DAYS}`),
    ]);

    if (b1Resp?.height > 0) {
      [taHist1d, tsHist1d] = await Promise.all([
        multi(sdkChain, ABI.totalAssets, targets, b1Resp.height),
        multi(sdkChain, ABI.totalSupply, targets, b1Resp.height),
      ]);
    }
    if (b7Resp?.height > 0) {
      [taHist7d, tsHist7d] = await Promise.all([
        multi(sdkChain, ABI.totalAssets, targets, b7Resp.height),
        multi(sdkChain, ABI.totalSupply, targets, b7Resp.height),
      ]);
    }
    if (b30Resp?.height > 0) {
      [taHist30d, tsHist30d] = await Promise.all([
        multi(sdkChain, ABI.totalAssets, targets, b30Resp.height),
        multi(sdkChain, ABI.totalSupply, targets, b30Resp.height),
      ]);
    }
  } catch (e) {
    // Historical block lookup failed on this chain; APY fields fall back to 0
  }

  const validAssets = [...new Set(assets.filter(Boolean).map(a => a.toLowerCase()))];
  const priceKeys = validAssets.map(a => `${sdkChain}:${a}`).join(',');
  const priceResp = priceKeys
    ? await fetchJson(getPriceApiUrl(`/prices/current/${priceKeys}`))
    : { coins: {} };
  const priceMap = priceResp?.coins || {};

  return vaults.map((v, i) => {
    const asset = assets[i];
    const undDec = underlyingDecimals[i] != null ? Number(underlyingDecimals[i]) : null;
    const ta = totalAssetsArr[i];
    const ts = totalSupplyArr[i];
    const pps = ppsRaw[i];
    const sym = shareSymbols[i];

    if (!asset || undDec == null || ta == null || ts == null || pps == null) return null;

    const priceUsd = priceMap[`${sdkChain}:${asset.toLowerCase()}`]?.price;
    if (priceUsd == null) return null;

    const tvlUsd = (Number(ta) / 10 ** undDec) * priceUsd;
    const pricePerShare = Number(pps) / 10 ** undDec;

    const rNow = ppsRatio(ta, ts);
    const r1d = ppsRatio(taHist1d[i], tsHist1d[i]);
    const r7d = ppsRatio(taHist7d[i], tsHist7d[i]);
    const r30d = ppsRatio(taHist30d[i], tsHist30d[i]);

    const apy1d = annualizedApy(rNow, r1d, 1);
    const apyBase7d = annualizedApy(rNow, r7d, 7);
    const apyBase30d = annualizedApy(rNow, r30d, 30);

    // Use 30d as primary apyBase for stability (smooths through harvest-driven PPS jumps
    // like Spectra MetaVaults); fall back to 7d then 1d if archive RPC unavailable on chain.
    // Vaults younger than 7 days (no share price 7d ago) report 0 rather than a 1d
    // annualisation of their first NAV marks, which is too noisy to be meaningful.
    // Judged per vault: multi() uses permitFailure, so a failed archive read yields null
    // values (keep the 1d fallback); only values read back with no share price (e.g. zero
    // supply 7d ago) mean the vault is too young.
    const hist7dRead = taHist7d[i] != null && tsHist7d[i] != null;
    const tooYoungFor7d = hist7dRead && r7d == null;
    let apyBase = apyBase30d;
    if (apyBase === 0 && apyBase7d > 0) apyBase = apyBase7d;
    if (apyBase === 0 && apy1d > 0 && !tooYoungFor7d) apyBase = apy1d;

    return {
      pool: `${v.address.toLowerCase()}-${sdkChain}`,
      chain: sdkChain,
      project: 'gami-labs',
      symbol: sym || v.name,
      tvlUsd,
      apyBase,
      apyBase7d,
      pricePerShare,
      underlyingTokens: [asset.toLowerCase()],
      poolMeta: v.name,
      url: v.url,
    };
  }).filter(Boolean);
}

// Midas mTokens (e.g. turtlePST, co-curated with Turtle): plain ERC20 share tokens, NOT
// ERC-4626 (no asset()/convertToAssets()). Their own getDataInBase18() data feed returns the
// USD price per share (scaled 1e18); TVL = totalSupply * price, APY = feed price growth.
async function processMidas(sdkChain, vaults) {
  const tokenTargets = vaults.map(v => ({ target: v.address }));
  const feedTargets = vaults.map(v => ({ target: v.feed }));

  const [supplies, shareDecimals, symbols, priceNow] = await Promise.all([
    multi(sdkChain, ABI.totalSupply, tokenTargets),
    multi(sdkChain, ABI.decimals, tokenTargets),
    multi(sdkChain, ABI.symbol, tokenTargets),
    multi(sdkChain, ABI.getDataInBase18, feedTargets),
  ]);

  const now = Math.floor(Date.now() / 1000);
  let price7d = vaults.map(() => null);
  let price30d = vaults.map(() => null);
  try {
    const [b7Resp, b30Resp] = await Promise.all([
      getPriceApiData(`/block/${sdkChain}/${now - ONE_WEEK}`),
      getPriceApiData(`/block/${sdkChain}/${now - THIRTY_DAYS}`),
    ]);
    if (b7Resp?.height > 0) price7d = await multi(sdkChain, ABI.getDataInBase18, feedTargets, b7Resp.height);
    if (b30Resp?.height > 0) price30d = await multi(sdkChain, ABI.getDataInBase18, feedTargets, b30Resp.height);
  } catch (e) {
    // Historical feed reads unavailable; APY fields fall back to 0
  }

  return vaults.map((v, i) => {
    const supply = supplies[i];
    const shareDec = shareDecimals[i] != null ? Number(shareDecimals[i]) : null;
    const pNow = priceNow[i];
    if (supply == null || shareDec == null || pNow == null) return null;

    const priceUsd = Number(pNow) / 1e18;
    const tvlUsd = (Number(supply) / 10 ** shareDec) * priceUsd;

    const p7 = price7d[i] != null ? Number(price7d[i]) / 1e18 : null;
    const p30 = price30d[i] != null ? Number(price30d[i]) / 1e18 : null;
    const apyBase7d = annualizedApy(priceUsd, p7, 7);
    const apyBase30d = annualizedApy(priceUsd, p30, 30);
    let apyBase = apyBase30d;
    if (apyBase === 0 && apyBase7d > 0) apyBase = apyBase7d;

    return {
      pool: `${v.address.toLowerCase()}-${sdkChain}`,
      chain: sdkChain,
      project: 'gami-labs',
      symbol: symbols[i] || v.name,
      tvlUsd,
      apyBase,
      apyBase7d,
      pricePerShare: priceUsd,
      underlyingTokens: [(v.underlying || v.address).toLowerCase()],
      poolMeta: v.name,
      url: v.url,
    };
  }).filter(Boolean);
}

// Spectra vaults: pull authoritative TVL and APY from the Spectra API, matched by the
// underlying MetaVault address. Reported under the gami-labs project with Gami branding.
async function processSpectra(sdkChain, vaults) {
  const slug = SPECTRA_SLUG[sdkChain];
  if (!slug) return [];

  let mvs;
  try {
    const data = await fetchJson(spectraApiUrl(slug), {
      headers: { 'x-client-id': 'defillama' },
    });
    mvs = data.flat();
  } catch (e) {
    // Spectra API unavailable; skip rather than emit an undercounted on-chain TVL
    return [];
  }

  // Reward-token addresses live on the pools endpoint; a failure here only means we
  // emit the pools without rewardTokens, so keep it non-fatal.
  const rewardAddrBySymbol = {};
  try {
    const pools = await fetchJson(spectraPoolsUrl(slug), {
      headers: { 'x-client-id': 'defillama' },
    });
    collectRewardAddrs(pools, rewardAddrBySymbol);
  } catch (e) {}

  const byAddr = {};
  for (const mv of mvs) byAddr[(mv.address || '').toLowerCase()] = mv;

  return vaults.map(v => {
    const mv = byAddr[v.spectraMetavault.toLowerCase()];
    if (!mv || mv.status !== 'VISIBLE') return null;

    const tvlUsd = mv.tvl?.usd;
    if (tvlUsd == null) return null;

    const details = mv.liveApy?.details || {};
    const total = mv.liveApy?.total || 0;
    const apyBase = details.base || 0;

    // Reward APY is spread across rewards/ibtRewards/mvRewards, each keyed by token
    // symbol. Resolve those symbols to addresses via the pools endpoint join.
    const rewardSymbols = new Set([
      ...Object.keys(details.rewards || {}),
      ...Object.keys(details.ibtRewards || {}),
      ...Object.keys(details.mvRewards || {}),
    ]);
    const rewardTokens = [
      ...new Set(
        [...rewardSymbols]
          .map((sym) => rewardAddrBySymbol[sym.toLowerCase()])
          .filter(Boolean)
      ),
    ];

    return {
      pool: `${v.address.toLowerCase()}-${sdkChain}`,
      chain: sdkChain,
      project: 'gami-labs',
      symbol: mv.underlying.symbol,
      tvlUsd,
      apyBase,
      apyReward: total - apyBase, // remove native APY to isolate rewards
      pricePerShare: mv.price?.underlying, // assets per share, in underlying terms
      rewardTokens,
      underlyingTokens: [mv.underlying.address],
      poolMeta: v.name,
      url: v.url,
    };
  }).filter(Boolean);
}

// Stellar vaults: pull TVL (USD) and the August horizon/campaign APY split,
// matched by Soroban contract address. Reported under the gami-labs project.
async function processStellar() {
  let vaults;
  try {
    vaults = await fetchJson(AUGUST_API);
  } catch (e) {
    // August API unavailable; skip the Stellar vaults this run
    return [];
  }

  const byAddr = {};
  for (const v of vaults) byAddr[(v.address || '').toUpperCase()] = v;

  const server = new stellarSdk.rpc.Server(SOROBAN_RPC_URL);

  const pools = await Promise.all(STELLAR_VAULT_ADDRESSES.map(async addr => {
    const v = byAddr[addr.toUpperCase()];
    if (!v) return null;

    const tvlUsd = v.tvl;
    if (tvlUsd == null || !isFinite(tvlUsd)) return null;

    const meta = v.stellar_vault_metadata || {};
    const reportedApy = v.reported_apy?.apy; // decimal fraction, e.g. 0.07 = 7%
    // Index historical_apy only with a positive integer horizon.
    const horizon = v.default_apy_horizon;
    const histApy =
      Number.isInteger(horizon) && horizon > 0 ? v.historical_apy?.[horizon] : undefined;
    const histValid = Number.isFinite(histApy);
    const campaignApy = v.campaign_apy; // already in percent

    // pricePerShare is read on-chain (Soroban has no historical reads, so this is
    // best-effort: publish without it if the RPC is unavailable).
    let pricePerShare;
    try {
      pricePerShare = await stellarPricePerShare(server, addr, meta.deposit_token_decimals ?? 7);
    } catch (e) {
      // ignore — pricePerShare is optional
    }

    const pool = {
      pool: `${addr}-stellar`.toLowerCase(),
      chain: formatChain('stellar'),
      project: 'gami-labs',
      symbol: v.receipt_token_symbol || meta.deposit_token_symbol,
      tvlUsd,
      pricePerShare,
      underlyingTokens: meta.deposit_token_address ? [meta.deposit_token_address] : undefined,
      poolMeta: v.vault_name,
      url: `https://gamilabs.io/vaults/100148/${addr}`,
    };
    if (histValid) {
      pool.apyBase = histApy * 100;
      // Campaigns pay the vault underlying; August rewards carry only a symbol.
      const rewardToken = meta.deposit_token_address;
      if (campaignApy != null && Number.isFinite(campaignApy) && campaignApy > 0 && rewardToken) {
        pool.apyReward = campaignApy;
        pool.rewardTokens = [rewardToken];
      }
    } else {
      // No horizon history: publish the all-in reported target without a split.
      pool.apy = (reportedApy != null && Number.isFinite(reportedApy) ? reportedApy : 0) * 100;
    }
    return pool;
  }));

  return pools.filter(Boolean);
}

const apy = async () => {
  const groupByChain = (vaults) => vaults.reduce((acc, v) => {
    (acc[v.sdkChain] ||= []).push(v);
    return acc;
  }, {});

  const onchainByChain = groupByChain(VAULTS.filter(v => !v.isSpectra && !v.isMidas));
  const spectraByChain = groupByChain(VAULTS.filter(v => v.isSpectra));
  const midasByChain = groupByChain(VAULTS.filter(v => v.isMidas));

  // Isolate failures per source so one unreachable chain/API can't drop the whole adapter
  // (e.g. a chain not yet in the installed SDK, or a temporarily down external API).
  const safe = (p) => p.catch(() => []);

  const results = await Promise.all([
    ...Object.entries(onchainByChain).map(([chain, vaults]) => safe(processChain(chain, vaults))),
    ...Object.entries(spectraByChain).map(([chain, vaults]) => safe(processSpectra(chain, vaults))),
    ...Object.entries(midasByChain).map(([chain, vaults]) => safe(processMidas(chain, vaults))),
    safe(processStellar()),
  ]);

  return results.flat();
};

module.exports = {
  protocolId: '7954',
  timetravel: false,
  apy,
  url: 'https://gamilabs.io',
};
