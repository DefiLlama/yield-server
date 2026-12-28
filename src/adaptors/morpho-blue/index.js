const sdk = require('@defillama/sdk');
const { addMerklRewardApy } = require('../merkl/merkl-additional-reward');
const { getMerklRewardsForChain } = require('../merkl/merkl-by-identifier');
const { createRestReader } = require('./rest');

const CHAINS = {
  ethereum: 1,
  base: 8453,
  optimism: 10,
  hyperliquid: 999,
  katana: 747474,
  arbitrum: 42161,
  unichain: 130,
  polygon: 137,
  monad: 143,
  wc: 480,
  stable: 988,
  tempo: 4217,
  robinhood: 4663,
  arc: 5042,
  xlayer: 196
};

// Maps chain keys to URL slugs used by app.morpho.org
// Only entries that differ from the chain key need to be listed
const CHAIN_URL_SLUG = {
  hyperliquid: 'hyperevm',
  wc: 'worldchain',
  optimism: 'opmainnet',
  robinhood: 'robinhood-chain'
};

const getChainSlug = (chain) => CHAIN_URL_SLUG[chain] || chain;

// Drop pools whose 1d-realized APY exceeds this — broken liquidity adapters
// can return constant 1000%+ values across every Morpho field.
const MAX_REASONABLE_APY_PCT = 200;

const sanitizeApyPct = (decimalValue) => {
  if (decimalValue == null || !Number.isFinite(decimalValue)) return null;
  const pct = Math.max(decimalValue * 100, 0);
  if (pct > MAX_REASONABLE_APY_PCT) return null;
  return pct;
};

// Look up on-chain expiry for PT collateral tokens to filter expired ones.
// Tries both expiry() (Pendle) and maturity() (other protocols).
// Returns a Set of lowercase collateral addresses that are expired.
const EXPIRY_ABI = {
  inputs: [],
  name: 'expiry',
  outputs: [{ internalType: 'uint256', name: '', type: 'uint256' }],
  stateMutability: 'view',
  type: 'function',
};
const MATURITY_ABI = { ...EXPIRY_ABI, name: 'maturity' };

const getExpiredPTAddresses = async (ptMarkets, chain) => {
  if (ptMarkets.length === 0) return new Set();

  const nowSec = Math.floor(Date.now() / 1000);
  const expired = new Set();
  const calls = ptMarkets.map((m) => ({
    target: m.collateralAsset.address,
  }));

  // Try expiry() first, then maturity() for tokens that failed
  for (const abi of [EXPIRY_ABI, MATURITY_ABI]) {
    const remaining = calls.filter(
      (c) => !expired.has(c.target.toLowerCase())
    );
    if (remaining.length === 0) break;

    try {
      const { output } = await sdk.api.abi.multiCall({
        chain,
        abi,
        calls: remaining,
        permitFailure: true,
      });

      for (const result of output) {
        if (result.success && result.output) {
          const ts = Number(result.output);
          if (ts > 0 && ts < nowSec) {
            expired.add(result.input.target.toLowerCase());
          }
        }
      }
    } catch {
      // If multicall fails entirely, continue to next ABI
    }
  }

  return expired;
};

// Allowed adapter types for Vault V2.
// Vault V2 allocates to Vault V1 (MetaMorpho), Market V1, and Midnight fixed-rate markets.
const ALLOWED_ADAPTER_TYPES = [
  'morpho_vault_v1',
  'morpho_market_v1',
  'morpho_market_v1_v2',
  'midnight',
];

// The REST API serves no warnings. These listed vaults carry Morpho's
// deposit_disabled warning (checked 2026-12-21): holders still earn the
// reported APY, but new deposits are closed.
const DEPOSIT_DISABLED = new Set([
  '0x4ff4186188f8406917293a9e01a1ca16d3cf9e59', // ethereum, Vault V1
  '0xbeeff033f34c046626b8d0a041844c5d1a5409dd', // robinhood, Vault V2
]);
const isDepositDisabled = (address) =>
  DEPOSIT_DISABLED.has(address.toLowerCase());

const MIN_MERKL_WHITELIST_ELIGIBLE_TVL_USD = 100_000;

// A whitelist is flagged either in the identifier or as a campaign's
// params.whitelist (e.g. the Arc Galaxy USDC vault campaign pays one address).
const isWhitelistCampaign = (opportunity) =>
  /WHITELIST_CAMPAIGN$/i.test(opportunity?.identifier || '') ||
  (opportunity?.campaigns || []).some(
    (c) => (c?.params?.whitelist || []).length > 0
  );

const keepMorphoMerklOpportunity = (opportunity) => {
  if (!isWhitelistCampaign(opportunity)) return true;
  const eligibleTvlUsd = Number(opportunity.tvl);
  return (
    Number.isFinite(eligibleTvlUsd) &&
    eligibleTvlUsd >= MIN_MERKL_WHITELIST_ELIGIBLE_TVL_USD
  );
};

const buildVaultV2Pools = (earnV2, chain) =>
  earnV2
    // Filter vaults to only include those with allowed adapter types
    .filter((vault) => {
      // Check if vault has adapters
      return vault.adapterKinds.length > 0 &&
        vault.adapterKinds.every((kind) => ALLOWED_ADAPTER_TYPES.includes(kind));
    })
    .map((vault) => {
      const apyBase = sanitizeApyPct(vault.baseApyDay);
      if (apyBase == null) return null;

      return {
        pool: `morpho-vault-v2-${vault.address}-${chain}`,
        chain,
        project: 'morpho-blue',
        symbol: vault.symbol,
        apyBase,
        tvlUsd: vault.totalAssetsUsd || 0,
        underlyingTokens: [vault.asset.address],
        url: `https://app.morpho.org/${getChainSlug(chain)}/vault/${vault.address}`,
        frozen: isDepositDisabled(vault.address),
      };
    })
    .filter(Boolean);


const apy = async () => {
  const { fetchChainData } = createRestReader(process.env.MORPHO_API_KEY);
  let pools = [];
  let completedChains = 0;

  for (const [chain, chainId] of Object.entries(CHAINS)) {
    let chainData;
    try {
      chainData = await fetchChainData(chainId);
    } catch (error) {
      console.error(`Morpho REST: skipping ${chain} (chainId ${chainId}): ${error.message}`);
      continue;
    }
    completedChains++;
    const { earnV1, earnV2, borrow } = chainData;

    // Look up on-chain expiry for PT collateral tokens
    const ptMarkets = borrow.filter(
      (m) => m.collateralAsset?.symbol?.startsWith('PT-')
    );
    const expiredPTAddresses = await getExpiredPTAddresses(ptMarkets, chain);

    const earnV1Pools = earnV1
      .map((vault) => {
        const apyBase = sanitizeApyPct(vault.state.baseApyDay);
        if (apyBase == null) return null;

        // MetaMorpho shares are always 18-dec; assets aren't.
        const assetDecimals = Number(vault.asset.decimals);
        const totalAssetsRaw = Number(vault.state.totalAssets);
        const totalSupplyRaw = Number(vault.state.totalSupply);
        const pricePerShare =
          Number.isFinite(totalAssetsRaw) &&
          Number.isFinite(totalSupplyRaw) &&
          Number.isFinite(assetDecimals) &&
          totalSupplyRaw > 0
            ? (totalAssetsRaw / totalSupplyRaw) * 10 ** (18 - assetDecimals)
            : undefined;

        return {
          pool: `morpho-vault-v1-${vault.address}-${chain}`,
          chain,
          project: 'morpho-blue',
          symbol: vault.symbol,
          apyBase,
          tvlUsd: vault.state.totalAssetsUsd || 0,
          pricePerShare,
          underlyingTokens: [vault.asset.address],
          url: `https://app.morpho.org/${getChainSlug(chain)}/vault/${vault.address}`,
          frozen: isDepositDisabled(vault.address),
        };
      })
      .filter(Boolean);

    const earnV2Pools = buildVaultV2Pools(earnV2, chain);

    const borrowPools = borrow.map((market) => {
      if (
        !market.collateralAsset?.symbol ||
        !market.collateralAsset?.address ||
        !market.state
      ) {
        return null;
      }
      // Skip expired PT collateral markets
      if (
        expiredPTAddresses.has(market.collateralAsset.address.toLowerCase())
      ) {
        return null;
      }

      return {
        pool: `morpho-blue-${market.uniqueKey}-${chain}`,
        chain,
        project: 'morpho-blue',
        symbol: market.collateralAsset?.symbol,
        token: null,
        apyBase: 0,
        tvlUsd: market.state.collateralAssetsUsd || 0,
        underlyingTokens: [market.collateralAsset.address],
        apyBaseBorrow: (market.state.borrowApy ?? 0) * 100,
        totalSupplyUsd: market.state.collateralAssetsUsd ?? undefined,
        totalBorrowUsd: market.state.borrowAssetsUsd ?? 0,
        availableBorrowUsd: market.state.liquidityAssetsUsd ?? undefined,
        debtCeilingUsd:
          (market.state.supplyAssetsUsd ?? 0) - (market.state.borrowAssetsUsd ?? 0),
        ltv: market.lltv != null ? market.lltv / 1e18 : undefined,
        mintedCoin: market.loanAsset?.symbol,
        borrowToken: market.loanAsset?.address,
        borrowable: Number(market.lltv) > 0,
        borrowMarketOnly: true,
        url: `https://app.morpho.org/${getChainSlug(chain)}/market/${market.uniqueKey}`,
      };
    });

    pools = [...pools, ...earnV1Pools, ...earnV2Pools, ...borrowPools];
  }
  if (!completedChains) throw new Error('All Morpho REST chains failed');

  const uniquePools = Array.from(
    pools
      .reduce((map, pool) => {
        if (!pool) return map;
        const key = pool.pool; // pool.pool already contains the full unique ID
        if (!map.has(key) || pool.tvlUsd > map.get(key).tvlUsd) {
          map.set(key, pool);
        }
        return map;
      }, new Map())
      .values()
  );

  const filteredPools = uniquePools.filter(Boolean);

  // Phase 1: fetch merkl rewards by mainProtocolId=morpho (catches tagged vaults)
  const poolsAfterProtocol = await addMerklRewardApy(
    filteredPools,
    'morpho',
    (p) => {
      const match = p.pool.match(/0x[a-fA-F0-9]{40}/);
      return match ? match[0] : p.pool;
    },
    keepMorphoMerklOpportunity
  );

  // Phase 2: for vault pools that didn't get merkl rewards, try by-identifier
  // Many MetaMorpho vaults have merkl campaigns but aren't tagged with protocol.id=morpho
  const vaultPrefixes = ['morpho-vault-v1-', 'morpho-vault-v2-'];
  const unrewarded = poolsAfterProtocol.filter(
    (p) =>
      vaultPrefixes.some((pfx) => p.pool.startsWith(pfx)) &&
      !p.apyReward &&
      (!p.rewardTokens || p.rewardTokens.length === 0)
  );

  if (unrewarded.length > 0) {
    // Group by chain and batch-query merkl
    const byChain = {};
    for (const p of unrewarded) {
      const chain = p.chain.toLowerCase();
      if (!byChain[chain]) byChain[chain] = [];
      const match = p.pool.match(/0x[a-fA-F0-9]{40}/);
      if (match) byChain[chain].push({ pool: p, addr: match[0] });
    }

    for (const [chain, entries] of Object.entries(byChain)) {
      const addrs = entries.map((e) => e.addr);
      const rewards = await getMerklRewardsForChain(addrs, chain, {
        batchSize: 10,
      });

      for (const entry of entries) {
        const reward = rewards[entry.addr.toLowerCase()];
        if (reward && reward.apyReward > 0) {
          entry.pool.apyReward = reward.apyReward;
          entry.pool.rewardTokens = reward.rewardTokens;
        }
      }
    }
  }

  return poolsAfterProtocol;
};

module.exports = {
  protocolId: '4025',
  apy,
};
