const sdk = require('@defillama/sdk');
const utils = require('../utils');
const { merklGet, isNonTokenReward } = require('../merkl/merkl-client');

const API_URL = 'https://yield.accountable.capital/api/loan';
const chainIdToName = { 1: 'ethereum', 56: 'bsc', 143: 'monad', 1672: 'pharos', 4114: 'citrea', 4663: 'robinhood' };
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

const isLooping = (item) => item.loan_implementation === 'LOOPING';

const abis = {
    asset: 'function asset() view returns (address)',
    convertToAssets: 'function convertToAssets(uint256 shares) view returns (uint256)',
    vault: 'function vault() view returns (address)',
};

// Resolve each loan's vault + underlying on-chain. The loan contract exposes
// both vault() and asset(), so one multicall per chain replaces a per-loan API
// request each. The marketplace API rate-limits those bursts (503), and a
// dropped response previously left the pool with no vault -> no on-chain stats
// (undefined totalSupplyUsd / totalBorrowUsd / underlyingTokens).
const fetchLoanMeta = async(loansByChain) => {
    const map = {};
    await Promise.all(
        Object.entries(loansByChain).map(async([chain, loans]) => {
            const [vaultsRes, assetsRes] = await Promise.all([
                sdk.api.abi.multiCall({
                    chain,
                    abi: abis.vault,
                    calls: loans.map((l) => ({ target: l.loan_address })),
                    permitFailure: true,
                }),
                sdk.api.abi.multiCall({
                    chain,
                    abi: abis.asset,
                    calls: loans.map((l) => ({ target: l.loan_address })),
                    permitFailure: true,
                }),
            ]);
            loans.forEach((l, i) => {
                const vault = vaultsRes.output[i].output;
                const asset = assetsRes.output[i].output;
                if (vault && vault !== ZERO_ADDRESS)
                    map[l.id] = {
                        vault: vault.toLowerCase(),
                        asset: asset || null,
                    };
            });
        })
    );
    return map;
};

const getVaultAddressesFromApi = async() => {
    const { items } = await utils.getData(API_URL);
    const vaults = items
        .map((item) => item.on_chain_loan.loan.vault)
        .filter((addr) => addr && addr !== ZERO_ADDRESS)
        .map((addr) => addr.toLowerCase());
    return Array.from(new Set(vaults));
};

const getVaultStats = async(vaults, chain = 'monad') => {
    if (!vaults.length) return {};

    const [suppliesRes, underlyingsRes] = await Promise.all([
        sdk.api.abi.multiCall({
            chain,
            abi: 'erc20:totalSupply',
            calls: vaults.map((vault) => ({ target: vault })),
            permitFailure: true,
        }),
        sdk.api.abi.multiCall({
            chain,
            abi: abis.asset,
            calls: vaults.map((vault) => ({ target: vault })),
            permitFailure: true,
        }),
    ]);

    const supplies = suppliesRes.output.map((o) => o.output);
    const underlyings = underlyingsRes.output.map((o) => o.output);

    const [totalAssetsRes, liquidityRes] = await Promise.all([
        sdk.api.abi.multiCall({
            chain,
            abi: abis.convertToAssets,
            calls: vaults.map((vault, i) => ({
                target: vault,
                params: [supplies[i]],
            })),
            permitFailure: true,
        }),
        sdk.api.abi.multiCall({
            chain,
            abi: 'erc20:balanceOf',
            calls: vaults.map((vault, i) => ({
                target: underlyings[i],
                params: vault,
            })),
            permitFailure: true,
        }),
    ]);

    const totalAssets = totalAssetsRes.output.map((o) => o.output);
    const liquidity = liquidityRes.output.map((o) => o.output);
    return vaults.reduce((acc, address, i) => {
        acc[address] = {
            totalAssets: totalAssets[i],
            totalBorrowed: Number(totalAssets[i]) - Number(liquidity[i] || 0),
            tvl: liquidity[i],
            underlying: underlyings[i],
        };
        return acc;
    }, {});
};

// Looping vaults have no rolling-window APY in the API: apy_7d repeats net_apy,
// an estimate that doesn't match what the share price pays. Annualize the 7d
// share price growth instead, compounded like the API does for NAV vaults.
const getSharePriceApy = async(vaults, chain) => {
    const now = Math.floor(Date.now() / 1000);
    const blocks = await utils.getBlocksByTime([now, now - 7 * 24 * 60 * 60], chain);
    const [current, previous] = await Promise.all(
        blocks.map((block) =>
            sdk.api.abi.multiCall({
                chain,
                block,
                abi: abis.convertToAssets,
                calls: vaults.map((vault) => ({
                    target: vault,
                    params: ['1000000000000000000'],
                })),
                permitFailure: true,
            })
        )
    );
    return Object.fromEntries(
        vaults.map((vault, i) => {
            const growth = Number(current.output[i].output) / Number(previous.output[i].output);
            const apy = (growth ** (365 / 7) - 1) * 100;
            // No price 7d ago (younger vault): no apyBase, same as NAV vaults.
            return [vault, growth > 0 && Number.isFinite(apy) ? apy : null];
        })
    );
};

const getNonTokenRewards = async(loans) => {
    const keys = new Set(
        loans.flatMap((item) =>
            (item.rewards_apy_boost?.boosts_by_token || [])
                .filter((b) => b?.token_address)
                .map((b) => `${item.chain_id}:${b.token_address.toLowerCase()}`)
        )
    );
    const nonToken = new Set();
    await Promise.all(
        [...keys].map(async(key) => {
            const [chainId, address] = key.split(':');
            try {
                const [token] = await merklGet('/v4/tokens', { params: { chainId, address } });
                if (isNonTokenReward(token)) nonToken.add(key);
            } catch (e) {
                console.error(`accountable: Merkl token type lookup failed for ${key}: ${e.message}`);
            }
        })
    );
    return nonToken;
};

const apy = async() => {
    const { items } = await utils.getData(API_URL);
    const activeLoans = items.filter(
        (item) => item.loan_state === 3 && chainIdToName[item.chain_id]
    );

    const loansByChain = {};
    activeLoans.forEach((item) => {
        const chain = chainIdToName[item.chain_id];
        (loansByChain[chain] ||= []).push(item);
    });
    const loanMetaMap = await fetchLoanMeta(loansByChain);

    const vaultsByChain = {};
    activeLoans.forEach((item) => {
        const meta = loanMetaMap[item.id];
        if (!meta) return;
        const chain = chainIdToName[item.chain_id];
        (vaultsByChain[chain] ||= new Set()).add(meta.vault);
    });
    const vaultStats = {};
    await Promise.all(
        Object.entries(vaultsByChain).map(async([chain, vaultSet]) => {
            const stats = await getVaultStats(Array.from(vaultSet), chain);
            for (const [address, s] of Object.entries(stats)) {
                vaultStats[`${chain}:${address}`] = s;
            }
        })
    );

    const loopingVaultsByChain = {};
    activeLoans.filter(isLooping).forEach((item) => {
        const meta = loanMetaMap[item.id];
        if (!meta) return;
        (loopingVaultsByChain[chainIdToName[item.chain_id]] ||= []).push(meta.vault);
    });
    const sharePriceApy = {};
    await Promise.all(
        Object.entries(loopingVaultsByChain).map(async([chain, vaults]) => {
            try {
                const apys = await getSharePriceApy(vaults, chain);
                for (const [address, value] of Object.entries(apys)) {
                    sharePriceApy[`${chain}:${address}`] = value;
                }
            } catch (e) {
                console.error(`accountable: share price APY failed on ${chain}: ${e.message}`);
            }
        })
    );

    const underlyingsByChain = {};
    activeLoans.forEach((item) => {
        const meta = loanMetaMap[item.id];
        if (!meta?.asset) return;
        const chain = chainIdToName[item.chain_id];
        (underlyingsByChain[chain] ||= new Set()).add(meta.asset.toLowerCase());
    });
    const pricesByChainToken = {};
    await Promise.all(
        Object.entries(underlyingsByChain).map(async([chain, addressSet]) => {
            const { pricesByAddress } = await utils.getPrices(Array.from(addressSet), chain);
            for (const [address, price] of Object.entries(pricesByAddress)) {
                pricesByChainToken[`${chain}:${address.toLowerCase()}`] = price;
            }
        })
    );
    const nonTokenRewards = await getNonTokenRewards(activeLoans);

    return Promise.all(
        activeLoans.map(async(item) => {
            const chainName = chainIdToName[item.chain_id];
            const meta = loanMetaMap[item.id];
            const vaultAddress = meta?.vault;
            const stats = vaultAddress ? vaultStats[`${chainName}:${vaultAddress}`] || {} : {};
            const d = Number(item.asset_decimals);
            const decimals = Number.isFinite(d) ? d : null;
            const underlying = meta?.asset || stats.underlying;
            const priceUsd = underlying
                ? pricesByChainToken[`${chainName}:${underlying.toLowerCase()}`]
                : undefined;
            const toUsd = (raw) => {
                if (raw == null || decimals == null || priceUsd == null) return null;
                return (Number(raw) / 10 ** decimals) * priceUsd;
            };
            const rewardBoostPct = Number(item?.rewards_apy_boost?.total_apy_boost_percent ?? 0);
            const pointBoostPct = Number(item?.all_points_apy_boost?.total_apy_boost_percent ?? 0);

            // Share-price (yield-strategy / NAV) vaults expose rolling-window net
            // APY. Use the 7d window, falling back to 30d. We do NOT fall back to
            // since-inception (maintainer caps the horizon at 30d), so a NAV vault
            // younger than 7d reports no apyBase until a 7d/30d window exists.
            // A non-null apy_inception_annualized is only the discriminator for NAV
            // vaults here (contractual open/fixed-term vaults also carry apy_7d, so
            // it can't be used for detection); they take the net_apy path.
            const navWindowApy = item.apy_7d ?? item.apy_30d;
            const baseApy = isLooping(item)
                ? sharePriceApy[`${chainName}:${vaultAddress}`] ?? null
                : item.apy_inception_annualized != null
                    ? (navWindowApy != null ? Number(navWindowApy) : null)
                    : item.net_apy != null
                        ? Number(item.net_apy) - (rewardBoostPct + pointBoostPct)
                        : null;

            // Rewards must be live tokens only (DefiLlama policy). Points (e.g.
            // ACC, not yet launched) are excluded from apyReward / rewardTokens
            // and surfaced via poolMeta instead; so are Merkl point and pre-TGE
            // tokens (e.g. PIKU).
            const boosts = item?.rewards_apy_boost?.boosts_by_token || [];
            const isNonToken = (b) =>
                nonTokenRewards.has(`${item.chain_id}:${b?.token_address?.toLowerCase()}`);
            const nonTokenBoostPct = boosts
                .filter(isNonToken)
                .reduce((sum, b) => sum + Number(b.apy_boost_percent || 0), 0);
            const rewardTokens = Array.from(
                new Set(
                    boosts
                        .filter((b) => !isNonToken(b))
                        .map((b) => b?.token_address)
                        .filter(Boolean)
                        .map((addr) => addr.toLowerCase())
                )
            );

            const apyReward = rewardTokens.length
                ? rewardBoostPct - nonTokenBoostPct || null
                : null;

            const pointNames = (item?.all_points_apy_boost?.boosts_by_points || [])
                .map((b) => b?.point_name)
                .filter(Boolean);
            const poolMeta = pointNames.length
                ? `Earn ${pointNames.map((n) => n.replace(/\s*points?$/i, '')).join(', ')} Points`
                : undefined;
            const supplyCapUsd = Number(item.capacity) > 0 ? toUsd(item.capacity) : null;

            return {
                pool: `${item.loan_address}-${chainName}`.toLowerCase(),
                token: vaultAddress ?? null,
                chain: utils.formatChain(chainName),
                project: 'accountable',
                symbol: item.asset_symbol,
                // Deposited principal, not share-price market value.
                tvlUsd: toUsd(item.tvl) ?? item.tvl_in_usd ?? null,
                ...(supplyCapUsd != null && { supplyCapUsd }),
                apyBase: baseApy,
                apyReward,
                rewardTokens,
                poolMeta,
                url: `https://yield.accountable.capital/vaults/${item.loan_address}`,
                totalSupplyUsd: toUsd(stats.totalAssets) ?? undefined,
                totalBorrowUsd: toUsd(stats.totalBorrowed) ?? undefined,
                underlyingTokens: underlying ? [underlying] : undefined,
            };
        })
    );
};

module.exports = {
  protocolId: '7092',
    timetravel: false,
    apy,
};
