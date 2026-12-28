// adapters/nest-vaults.js
const sdk = require('@defillama/sdk');
const utils = require('../utils');

const DETAILS_URL = 'https://api.nest.credit/v1/vaults/details';
const POSITIONS_URL = 'https://api.nest.credit/v1/vaults';
const PLUME_CHAIN_ID = 98866;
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
          // Plume keeps the original id so its history carries over.
          pool: isPlume ? address : `${address}-${chain}`,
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

// Vaults Nest leaves out of its app (live=false) that still earn a steady yield for their holders.
// Named, because no field in the API or on chain tells them from the retired, test and
// market-priced vaults on the same list. They hold only shares of other Nest vaults.
const HIDDEN_VAULTS = [
  '0x7f80d7a9c0dfe52de38692f4642a5aa3d3a7f5dd', // nETHERFI
  '0x3275094a30d4a9d154e936134357ba017f0001e6', // nBYBIT3
  '0x1d46bc6ba4fb882bf569363b1dbbc37f1cea813a', // nGRVT2
];
// The vaults they hold, on Plume and Ethereum. A share they hold elsewhere counts only where it is.
const HELD_VAULTS = [
  '0x119dd7daff816f29d7ee47596ae5e4bdc4299165', // nOPAL
  '0x1f37620a0e0660db3cdbb8cdbf62d8099f959925', // FACTOR
  '0x63810d7f1c7b4dbfb60c173ba120a2be98b59e13', // nCLOA
  '0x066d10e240999aea6798b2e2ca0bdac2923cbdff', // nFXCF
  '0x6fec234e8801ed88964bc058a0f9fbcc9fcbd2eb', // nPRIME
];
const HELD_POOLS = new Map(
  HELD_VAULTS.flatMap((target) => [
    [target, { target, chain: 'plume_mainnet' }],
    [`${target}-ethereum`, { target, chain: 'ethereum' }],
  ])
);
// yield-server-v2 holds back a pool that drops more than 5x and rejects one under 1,000 USD, and
// serves its old TVL meanwhile. A quarter of a held pool always stays in it, so it does neither.
const MAX_MOVED = 3 / 4;
// Pools below this are not shown, so they take no TVL from another pool.
const MIN_TVL = 10000;

const isHidden = (v) => HIDDEN_VAULTS.includes(v.vaultAddress?.toLowerCase());
const sum = (values) => values.reduce((total, value) => total + value, 0);

// The shown pools of each hidden vault, in the order of HIDDEN_VAULTS. Null for one without any
// pool: Nest has wound it down, or its price could not be read.
const getHiddenPools = async (vaults) => {
  const res = await utils.getData(`${DETAILS_URL}?live=false`);
  // Nest can bring one back to its app, and it is then on the first list.
  const listed = [...vaults, ...res.data].filter(isHidden);
  const pools = [];
  for (const address of HIDDEN_VAULTS) {
    const vault = listed.find((v) => v.vaultAddress.toLowerCase() === address);
    const own = vault ? await vaultPools(vault) : [];
    pools.push(own.length ? own.filter((p) => p.tvlUsd >= MIN_TVL) : null);
  }
  return pools;
};

// USD of a pool that each hidden vault holds.
const getHeldUsd = async ({ pool, tvlUsd }) => {
  const { target, chain } = HELD_POOLS.get(pool);
  const [supply, balances] = await Promise.all([
    sdk.api.erc20.totalSupply({ target, chain }),
    sdk.api.abi.multiCall({
      chain,
      abi: 'erc20:balanceOf',
      calls: HIDDEN_VAULTS.map((owner) => ({ target, params: [owner] })),
    }),
  ]);
  return balances.output.map(
    ({ output }) => (tvlUsd * Number(output)) / Number(supply.output)
  );
};

// The held pools and the hidden vaults' pools, each share counted in one of them: what a hidden
// vault holds moves from the held pool to its own, up to MAX_MOVED of the held pool.
const splitHeldPools = async (heldPools, vaults) => {
  for (const [id, { target, chain }] of HELD_POOLS) {
    const isListed = vaults.some(
      (v) => v.vaultAddress?.toLowerCase() === target
    );
    if (!isListed || heldPools.some(({ pool }) => pool === id)) continue;
    if ((await getSupply(chain, target)) > 0)
      throw new Error(`${target} on ${chain} has shares and no pool`);
  }
  const hidden = await getHiddenPools(vaults);
  const movedTo = HIDDEN_VAULTS.map(() => 0);
  const unread = HIDDEN_VAULTS.map(() => 0);
  const split = [];
  for (const pool of heldPools) {
    const held = (await getHeldUsd(pool)).map((usd, i) => {
      if (!hidden[i]) unread[i] += usd;
      return hidden[i]?.length ? usd : 0;
    });
    const moved = Math.min(sum(held), pool.tvlUsd * MAX_MOVED);
    held.forEach((usd, i) => {
      if (usd > 0) movedTo[i] += (moved * usd) / sum(held);
    });
    split.push({ ...pool, tvlUsd: pool.tvlUsd - moved });
  }
  // A vault that has wound down holds nothing. This one does, so its price was not read.
  unread.forEach((usd, i) => {
    if (usd >= MIN_TVL) throw new Error(`${HIDDEN_VAULTS[i]} was not read`);
  });
  hidden.forEach((pools, i) => {
    if (!pools) return;
    const total = sum(pools.map(({ tvlUsd }) => tvlUsd));
    for (const pool of pools)
      split.push({ ...pool, tvlUsd: (movedTo[i] * pool.tvlUsd) / total });
  });
  if (!split.every(({ tvlUsd }) => Number.isFinite(tvlUsd)))
    throw new Error('a holding was not read');
  return split;
};

const poolsFunction = async () => {
  const res = await utils.getData(`${DETAILS_URL}?live=true`);
  const vaults = Array.isArray(res?.data) ? res.data : [];

  // One vault at a time: parallel reads across every vault overload the public Plume RPC.
  // Read errors propagate, so a failed run keeps the last good values instead of dropping pools.
  const pools = [];
  for (const v of vaults)
    if (!isHidden(v)) pools.push(...(await vaultPools(v)));

  const isHeld = ({ pool }) => HELD_POOLS.has(pool);
  const others = pools.filter((p) => !isHeld(p));
  let split = [];
  try {
    split = await splitHeldPools(pools.filter(isHeld), vaults);
  } catch (e) {
    // Sent in part, these pools would count shares twice or never. The last full run stays right.
    console.error(
      `plume-vaults: held and hidden pools wait for a full run: ${e.message}`
    );
  }

  return [...others, ...split].filter(
    (p) => p.pool && p.chain && Number.isFinite(p.tvlUsd)
  );
};

module.exports = {
  protocolId: '5284',
  timetravel: false,
  apy: poolsFunction,
  url: 'https://app.plume.org/vaults',
};
