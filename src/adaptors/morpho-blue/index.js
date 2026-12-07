const { request, gql } = require('graphql-request');
const sdk = require('@defillama/sdk');
const { addMerklRewardApy } = require('../merkl/merkl-additional-reward');
const { getMerklRewardsForChain } = require('../merkl/merkl-by-identifier');

const GRAPH_URL = 'https://api.morpho.org/graphql';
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

/**
 * IMPORTANT: This adapter handles the morpho-v1 related protocol which includes:
 * - Morpho Market V1 (formerly Morpho Blue markets) → borrow pools
 * - Morpho Vault V1 (formerly MetaMorpho vaults) → earn pools
 * - Morpho Vault V2 allocating into either Morpho Vault V1 or Morpho Market V1 → earn pools
 *
 * Morpho Vault V2 allocates through adapters to Vault V1 and Market V1 ONLY for now.
 *
 * For more details on field definitions, see: https://api.morpho.org/graphql
 */

const gqlQueries = {
  marketsData: gql`
    query GetYieldsData($chainId: Int!, $skip: Int!) {
      markets(
        first: 100
        skip: $skip
        orderBy: SupplyAssetsUsd
        orderDirection: Desc
        where: { chainId_in: [$chainId], listed: true }
      ) {
        items {
          uniqueKey: marketId
          lltv
          reallocatableLiquidityAssets
          warnings {
            level
          }
          loanAsset {
            address
            symbol
            price { usd }
            decimals
          }
          collateralAsset {
            address
            symbol
            price { usd }
            decimals
          }
          state {
            supplyApy
            borrowApy
            netSupplyApy
            netBorrowApy
            supplyAssets
            borrowAssets
            collateralAssets
            collateralAssetsUsd
            supplyAssetsUsd
            borrowAssetsUsd
            liquidityAssetsUsd
            rewards {
              borrowApr
              asset {
                address
              }
            }
          }
        }
      }
    }
  `,
  metaMorphoVaults: gql`
    query GetVaultsData($chainId: Int!, $skip: Int!) {
      vaults(
        first: 100
        skip: $skip
        orderBy: TotalAssetsUsd
        orderDirection: Desc
        where: {
          chainId_in: [$chainId]
          totalAssetsUsd_gte: 10000
          listed: true
        }
      ) {
        items {
          chain {
            id
          }
          address
          name
          symbol
          warnings {
            level
            type
          }
          asset {
            address
            decimals
          }
          state {
            totalAssets
            totalAssetsUsd
            netApyDay: avgNetApy(lookback: ONE_DAY)
            baseApyDay: avgNetApyExcludingRewards(lookback: ONE_DAY)
            totalSupply
            allocation {
              supplyAssetsUsd
              market {
                uniqueKey: marketId
                state {
                  rewards {
                    asset {
                      address
                    }
                    supplyApr
                  }
                }
              }
            }
          }
        }
      }
    }
  `,
  vaultV2s: gql`
    query GetVaultV2Data($chainId: Int!, $skip: Int!) {
      vaultV2s(
        first: 100
        skip: $skip
        where: {
          chainId_in: [$chainId]
          totalAssetsUsd_gte: 10000
          listed: true
        }
      ) {
        items {
          address
          symbol
          name
          warnings {
            level
            type
          }
          asset {
            address
          }
          chain {
            id
          }
          totalAssetsUsd
          netApyDay: avgNetApy(lookback: ONE_DAY)
          baseApyDay: avgNetApyExcludingRewards(lookback: ONE_DAY)
          rewards {
            asset {
              address
            }
            supplyApr
          }
          adapters {
            items {
              type
            }
          }
        }
      }
    }
  `,
};

const isNegligible = (part, total, threshold = 0.01) => {
  // "part is negligible relative to total" <=> |part| / |total| < threshold
  const denom = Math.abs(total);
  if (denom === 0) {
    // If total is 0, treat any non-zero part as non-negligible.
    return Math.abs(part) === 0;
  }
  return Math.abs(part) / denom < threshold;
};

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

// Allowed adapter types for Vault V2
// Vault V2 only allocates to Vault V1 (MetaMorpho) and Market V1
const ALLOWED_ADAPTER_TYPES = ['MetaMorpho', 'MorphoMarketV1'];

const hasRedWarning = (item) =>
  item.warnings?.some((warning) => warning.level === 'RED');

const isDepositDisabled = (item) =>
  item.warnings?.some((warning) => warning.type === 'deposit_disabled');

// Vaults reviewed and kept despite a RED warning: deposit_disabled (at cap) and
// invalid_name/invalid_symbol don't stop holders earning the reported APY.
const RED_WARNING_ALLOWLIST = new Set([
  '0xbeeff033f34c046626b8d0a041844c5d1a5409dd',
  '0x4ff4186188f8406917293a9e01a1ca16d3cf9e59',
  '0x78b18e07dc43017fceaabad0751d6464c0f56b25',
]);

const isAllowlisted = (item) =>
  RED_WARNING_ALLOWLIST.has(item.address?.toLowerCase());

const MIN_MERKL_WHITELIST_ELIGIBLE_TVL_USD = 100_000;

const keepMorphoMerklOpportunity = (opportunity) => {
  if (!/WHITELIST_CAMPAIGN$/i.test(opportunity?.identifier || '')) return true;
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
      if (!vault.adapters?.items || vault.adapters.items.length === 0) {
        return false;
      }
      // Check if all adapters are of allowed types
      return vault.adapters.items.every((adapter) =>
        ALLOWED_ADAPTER_TYPES.includes(adapter.type)
      );
    })
    .map((vault) => {
      const netApy = sanitizeApyPct(vault.netApyDay);
      if (netApy == null) return null;

      const totalRewardApr =
        vault.rewards?.reduce(
          (sum, reward) => sum + (reward.supplyApr > 0 ? reward.supplyApr : 0),
          0
        ) || 0;
      const rewardsAreNegligible = isNegligible(totalRewardApr, vault.netApyDay);

      const rewardTokens = rewardsAreNegligible
        ? []
        : (vault.rewards || [])
            .filter((reward) => reward.supplyApr > 0)
            .map((reward) => reward.asset.address.toLowerCase());
      const rewardComponent = rewardsAreNegligible ? 0 : totalRewardApr;

      const apyReward = rewardComponent * 100;
      const apyBase = Math.max(netApy - rewardComponent * 100, 0);

      return {
        pool: `morpho-vault-v2-${vault.address}-${chain}`,
        chain,
        project: 'morpho-blue',
        symbol: vault.symbol,
        apyBase,
        tvlUsd: vault.totalAssetsUsd || 0,
        underlyingTokens: [vault.asset.address],
        url: `https://app.morpho.org/${getChainSlug(chain)}/vault/${vault.address}`,
        apyReward,
        rewardTokens,
        frozen: isDepositDisabled(vault),
      };
    })
    .filter(Boolean);

const fetchChainData = async (chainId) => {
  const fetchPage = async (query, variables, key) => {
    try {
      return await request(GRAPH_URL, query, variables);
    } catch (error) {
      // GraphQL may return partial data alongside errors — surface it only
      // when the expected key is present; otherwise fail so the chain is skipped.
      if (error.response?.data?.[key]) return error.response.data;
      throw error;
    }
  };

  const fetchAll = async (query, key) => {
    const all = [];
    let skip = 0;
    while (true) {
      let response;
      try {
        response = await fetchPage(query, { chainId, skip }, key);
      } catch (error) {
        // Mid-pagination failures (e.g. upstream 504 on a later page) shouldn't
        // discard pages we've already gathered — keep what we have and log.
        if (all.length > 0) {
          console.error(
            `morpho-v1: ${key} pagination failed for chainId ${chainId} at skip=${skip} after ${all.length} items: ${error.message}`
          );
          return all;
        }
        throw error;
      }
      const page = response[key];
      if (!page?.items?.length) break;
      all.push(...page.items);
      skip += 100;
    }
    return all;
  };

  // Run the three dataset queries independently so a single failure doesn't
  // discard the successful ones for this chain.
  const datasets = ['vaults', 'vaultV2s', 'markets'];
  const results = await Promise.allSettled([
    fetchAll(gqlQueries.metaMorphoVaults, 'vaults'),
    fetchAll(gqlQueries.vaultV2s, 'vaultV2s'),
    fetchAll(gqlQueries.marketsData, 'markets'),
  ]);

  const [vaults, vaultV2s, markets] = results.map((r, i) => {
    if (r.status === 'rejected') {
      console.error(
        `morpho-v1: ${datasets[i]} query failed for chainId ${chainId}: ${r.reason?.message}`
      );
      return [];
    }
    return r.value;
  });

  return {
    earnV1: vaults.filter(
      (v) => v.state !== null && (!hasRedWarning(v) || isAllowlisted(v))
    ),
    earnV2: vaultV2s.filter((v) => !hasRedWarning(v) || isAllowlisted(v)),
    borrow: markets.filter((m) => !hasRedWarning(m)),
  };
};

const apy = async () => {
  let pools = [];

  for (const [chain, chainId] of Object.entries(CHAINS)) {
    let chainData;
    try {
      chainData = await fetchChainData(chainId);
    } catch (error) {
      console.error(
        `morpho-v1: skipping ${chain} (chainId ${chainId}): ${error.message}`
      );
      continue;
    }
    const { earnV1, earnV2, borrow } = chainData;

    // Look up on-chain expiry for PT collateral tokens
    const ptMarkets = borrow.filter(
      (m) => m.collateralAsset?.symbol?.startsWith('PT-')
    );
    const expiredPTAddresses = await getExpiredPTAddresses(ptMarkets, chain);

    const OP_REWARD_OVERRIDE_VAULT =
      '0xc30ce6a5758786e0f640cc5f881dd96e9a1c5c59';
    const OP_TOKEN = '0x4200000000000000000000000000000000000042';

    const earnV1Pools = earnV1
      .map((vault) => {
        const additionalRewardTokens = new Set();
        vault.state.allocation.forEach((allocatedMarket) => {
          if (allocatedMarket.supplyAssetsUsd > 0) {
            allocatedMarket.market.state?.rewards?.forEach((rw) => {
              if (rw.supplyApr > 0) {
                additionalRewardTokens.add(rw.asset.address.toLowerCase());
              }
            });
          }
        });

        const baseApy = sanitizeApyPct(vault.state.baseApyDay);
        const netApy = sanitizeApyPct(vault.state.netApyDay);
        if (baseApy == null) return null;

        const rewardsApy =
          netApy != null ? Math.max(netApy - baseApy, 0) : 0;
        const isNegligibleApy =
          netApy == null || isNegligible(rewardsApy / 100, netApy / 100);

        let rewardTokens = isNegligibleApy ? [] : [...additionalRewardTokens];
        let apyReward = rewardTokens.length === 0 ? 0 : rewardsApy;
        let apyBase = rewardTokens.length === 0 ? (netApy ?? baseApy) : baseApy;

        if (
          vault.address.toLowerCase() === OP_REWARD_OVERRIDE_VAULT &&
          rewardsApy > 0
        ) {
          rewardTokens = [OP_TOKEN];
          apyReward = rewardsApy;
          apyBase = baseApy;
        }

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
            : null;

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
          apyReward,
          rewardTokens,
          frozen: isDepositDisabled(vault),
        };
      })
      .filter(Boolean);

    const earnV2Pools = buildVaultV2Pools(earnV2, chain);

    const borrowPools = borrow.map((market) => {
      if (!market.collateralAsset?.symbol || !market.state) return null;
      // Skip expired PT collateral markets
      if (
        expiredPTAddresses.has(market.collateralAsset.address.toLowerCase())
      ) {
        return null;
      }
      const rewardTokens = market.state.rewards
        .filter((reward) => reward.borrowApr > 0)
        .map((reward) => reward.asset.address);

      const apyRewardBorrow =
        Math.max(
          0,
          (market.state.borrowApy || 0) - (market.state.netBorrowApy || 0)
        ) * 100;
      const reallocatableLiquidityUsd =
        (Number(market.reallocatableLiquidityAssets || 0) /
          10 ** Number(market.loanAsset?.decimals || 0)) *
        Number(market.loanAsset?.price?.usd || 0);
      const availableBorrowUsd =
        (market.state.liquidityAssetsUsd ?? 0) + reallocatableLiquidityUsd;

      return {
        pool: `morpho-blue-${market.uniqueKey}-${chain}`,
        chain,
        project: 'morpho-blue',
        symbol: market.collateralAsset?.symbol,
        token: null,
        apyBase: 0,
        tvlUsd: market.state.collateralAssetsUsd || 0,
        underlyingTokens: [market.collateralAsset.address],
        apyBaseBorrow: market.state.borrowApy * 100,
        totalSupplyUsd: market.state.collateralAssetsUsd ?? undefined,
        totalBorrowUsd: market.state.borrowAssetsUsd ?? 0,
        availableBorrowUsd,
        debtCeilingUsd:
          market.state.supplyAssetsUsd - market.state.borrowAssetsUsd,
        ltv: market.lltv / 1e18,
        mintedCoin: market.loanAsset?.symbol,
        borrowToken: market.loanAsset?.address,
        borrowable: market.lltv > 0,
        borrowMarketOnly: true,
        url: `https://app.morpho.org/${getChainSlug(chain)}/market/${market.uniqueKey}`,
        apyRewardBorrow,
        rewardTokens: apyRewardBorrow > 0 ? rewardTokens : [],
      };
    });

    pools = [...pools, ...earnV1Pools, ...earnV2Pools, ...borrowPools];
  }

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
