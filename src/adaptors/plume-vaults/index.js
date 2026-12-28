// adapters/nest-vaults.js
const sdk = require('@defillama/sdk');
const utils = require('../utils');

const DETAILS_URL = 'https://api.nest.credit/v1/vaults/details';
const POSITIONS_URL = 'https://api.nest.credit/v1/vaults';
const PLUME_CHAIN_ID = 98866;
// Vaults Nest leaves out of its app (live=false) that still earn a steady yield for their holders.
// Named, because no field in the API or on chain tells them from the retired, test and
// market-priced vaults on the same list. They hold mostly shares of the vaults in the app.
const HIDDEN_VAULTS = [
  '0x7f80d7a9c0dfe52de38692f4642a5aa3d3a7f5dd', // nETHERFI
  '0x3275094a30d4a9d154e936134357ba017f0001e6', // nBYBIT3
  '0x1d46bc6ba4fb882bf569363b1dbbc37f1cea813a', // nGRVT2
];
// Nest API chain id for Solana mint inputs.
const SOLANA_CHAIN_ID = 9999999;

// Nest shares bridge across chains at the same address, so each chain gets its own pool sized by
// that chain's supply. Nest API chain key -> [SDK chain, chain id, display name].
// ponytail: chains the SDK lacks (arc) are skipped; add them when the SDK supports them.
const CHAINS = {
  plume: ['plume_mainnet', PLUME_CHAIN_ID],
  mainnet: ['ethereum', 1],
  base: ['base', 8453],
  bsc: ['bsc', 56],
  plasma: ['plasma', 9745],
  arbitrum: ['arbitrum', 42161],
  monad: ['monad', 143],
  robinhood: ['robinhood', 4663],
  avalanche: ['avax', 43114, 'Avalanche'],
  worldchain: ['wc', 480, 'World Chain'],
  morph: ['morph', 2818],
};

const getPlumePusd = (vault) =>
  (vault.liquidAssets || [])
    .find(
      (asset) =>
        asset?.chainId === PLUME_CHAIN_ID &&
        asset?.symbol === 'pUSD' &&
        asset?.contractAddress
    )
    ?.contractAddress.toLowerCase();

const getUnderlyingTokens = async (slug) => {
  try {
    const res = await utils.getData(`${POSITIONS_URL}/${slug}/positions`);
    const yieldAssets = res?.data?.positions?.yieldAssets || [];
    const tokens = yieldAssets
      .flatMap((asset) => asset?.tokens || [])
      .filter(
        (token) =>
          token?.chainId === PLUME_CHAIN_ID &&
          token?.tokenAddress &&
          Number(token?.position?.value || 0) > 0
      )
      .map((token) => token.tokenAddress.toLowerCase());

    return [...new Set(tokens)];
  } catch {
    return [];
  }
};

// Deposit assets the vault's redemption contracts accept on a chain.
const getChainAssets = (vault, chainId) => [
  ...new Set(
    (vault.nestVaults || [])
      .flatMap((nv) => nv?.chainAssets || [])
      .filter((a) => a?.chainId === chainId && a?.assetAddress)
      .map((a) => a.assetAddress.toLowerCase())
  ),
];

const getSupply = async (chain, target) => {
  let supply;
  try {
    supply = (await sdk.api.erc20.totalSupply({ target, chain })).output;
  } catch (e) {
    // The API can list a chain before the share is deployed there: no contract means no supply.
    if (e?.code === 'BAD_DATA' && e?.value === '0x') return 0;
    throw e;
  }
  if (!(Number(supply) > 0)) return 0;
  const decimals = await sdk.api.abi.call({
    target,
    chain,
    abi: 'erc20:decimals',
  });
  return Number(supply) / 10 ** Number(decimals.output);
};

// Plume keeps the original id so its history carries over.
const poolId = (address, chain) =>
  chain === 'plume_mainnet' ? address : `${address}-${chain}`;

const vaultPools = async (v) => {
  const address = (v.vaultAddress || '').toLowerCase();
  if (!address) return [];

  // Calculate 7-day APY, fallback to 0 if empty
  const apy7dSrc = v?.apy?.rolling7d;
  let apyBase = 0; // Default to 0 if empty

  if (apy7dSrc !== undefined && apy7dSrc !== null && apy7dSrc !== '') {
    const apy7day = Number(apy7dSrc) * 100;
    if (Number.isFinite(apy7day)) {
      apyBase = apy7day;
    }
  }

  // Share price in USD from the hub accountant (base asset is a USD stablecoin); Plume unless the API names another hub.
  const hubKey = Object.keys(v.chain || {}).find(
    (key) => v.chain[key]?.accountantType === 'hub'
  );
  const rate = await sdk.api.abi.call({
    target: v.accountantAddress,
    chain: CHAINS[hubKey]?.[0] || 'plume_mainnet',
    abi: 'uint256:getRate',
  });
  const price = Number(rate.output) / 10 ** Number(v.decimals);
  if (!Number.isFinite(price) || price <= 0) return [];

  const pusd = getPlumePusd(v);
  const plumeUnderlying = await getUnderlyingTokens(v.slug);
  if (!plumeUnderlying.length && pusd) {
    plumeUnderlying.push(pusd);
  }

  const base = {
    project: 'plume-vaults',
    symbol: v.symbol || 'NEST',
    apyBase,
    url: `https://app.plume.org/vaults/${v.slug}`,
  };

  const evmPools = await Promise.all(
    Object.keys(v.chain || {})
      .filter((key) => CHAINS[key])
      .map(async (key) => {
        const [chain, chainId, name] = CHAINS[key];
        const supply = await getSupply(chain, address);
        if (!(supply > 0)) return null;
        const isPlume = chain === 'plume_mainnet';
        const underlyingTokens = isPlume
          ? plumeUnderlying
          : getChainAssets(v, chainId);
        return {
          ...base,
          pool: poolId(address, chain),
          chain: name || utils.formatChain(chain),
          tvlUsd: supply * price,
          ...(underlyingTokens.length && { underlyingTokens }),
        };
      })
  );

  const mint = v?.solana?.mintAddress;
  let solanaPool = null;
  if (mint) {
    const supply = Number(await utils.getTotalSupply(mint));
    if (supply > 0) {
      // Deposit mints the vault accepts on Solana (case-sensitive, so not lowercased).
      const underlyingTokens = [
        ...new Set(
          (v.mintInputs || [])
            .filter((i) => i?.chainId === SOLANA_CHAIN_ID && i?.assetAddress)
            .map((i) => i.assetAddress)
        ),
      ];
      solanaPool = {
        ...base,
        pool: mint,
        chain: utils.formatChain('solana'),
        tvlUsd: supply * price,
        ...(underlyingTokens.length && { underlyingTokens }),
      };
    }
  }

  return [...evmPools, solanaPool].filter(Boolean);
};

// Shares of a vault's assets by the pool each token belongs to: { pool id: share of the vault }.
const getTvlCountedIn = async (v) => {
  const res = await utils.getData(`${POSITIONS_URL}/${v.slug}/positions`);
  const { liquidAssets, yieldAssets } = res.data.positions;
  const poolOf = ({ tokenAddress, chainId }) => {
    if (chainId === SOLANA_CHAIN_ID) return tokenAddress;
    const chain = Object.values(CHAINS).find(([, id]) => id === chainId)?.[0];
    return chain && poolId(tokenAddress.toLowerCase(), chain);
  };
  const sum = (values) => values.reduce((total, value) => total + value, 0);
  const assets = [
    ...liquidAssets,
    ...yieldAssets.flatMap(({ tokens }) => tokens),
  ].map((asset) => ({
    pool: poolOf(asset),
    value: Number(asset.position.value),
  }));
  const total = sum(assets.map(({ value }) => value));
  if (!(total > 0)) throw new Error('no positions');
  // A token that no pool is listed under, such as USDC, is left out by yield-server-v2.
  const held = {};
  for (const { pool, value } of assets)
    if (pool && value > 0) held[pool] = (held[pool] || 0) + value;
  // Debt can make the total smaller than what is held.
  const whole = Math.max(total, sum(Object.values(held)));
  return Object.fromEntries(
    Object.entries(held)
      .map(([pool, value]) => [pool, Math.floor((value / whole) * 1e6) / 1e6])
      .filter(([, share]) => share > 0)
  );
};

// A failed read here only costs the vault it belongs to.
const hiddenPools = async (vaults) => {
  const pools = [];
  for (const address of HIDDEN_VAULTS) {
    const v = vaults.find((x) => x.vaultAddress?.toLowerCase() === address);
    if (!v) continue;
    try {
      const own = await vaultPools(v);
      if (!own.length) continue;
      const tvlCountedIn = await getTvlCountedIn(v);
      pools.push(...own.map((p) => ({ ...p, tvlCountedIn })));
    } catch (e) {
      console.error(`plume-vaults: ${v.symbol} skipped: ${e.message}`);
    }
  }
  return pools;
};

const getVaults = async (live) => {
  const res = await utils.getData(`${DETAILS_URL}?live=${live}`);
  return Array.isArray(res?.data) ? res.data : [];
};

const poolsFunction = async () => {
  const vaults = await getVaults(true);
  const isHidden = (v) => HIDDEN_VAULTS.includes(v.vaultAddress?.toLowerCase());

  // One vault at a time: parallel reads across every vault overload the public Plume RPC.
  // Read errors propagate, so a failed run keeps the last good values instead of dropping pools.
  const pools = [];
  for (const v of vaults)
    if (!isHidden(v)) pools.push(...(await vaultPools(v)));

  // Nest can bring a hidden vault back to its app, so both lists are searched.
  const unlisted = await getVaults(false).catch((e) => {
    console.error(`plume-vaults: hidden vaults not listed: ${e.message}`);
    return [];
  });
  pools.push(...(await hiddenPools([...vaults, ...unlisted])));

  return pools.filter((p) => p.pool && p.chain && Number.isFinite(p.tvlUsd));
};

module.exports = {
  protocolId: '5284',
  timetravel: false,
  apy: poolsFunction,
  url: 'https://app.plume.org/vaults',
};
