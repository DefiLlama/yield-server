const lendingPoolABI = require('./lending-pool.json');
const sdk = require('@defillama/sdk');
const ethers = require('ethers');
const utils = require('../utils');
const abi = require('./abi')
const { getMerklRewardsForChain } = require('../merkl/merkl-by-identifier');
const { getV2VaultPools } = require('./v2-vaults');

const APYRegistry = "0x3161676467636Ce9027AC16268Fd351861b052b4";
const nativeToken = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";

const chainMapping = {
    ethereum: { chainId: '1' },
    avax: { chainId: '43114' },
    base: { chainId: '8453' },
    hyperliquid: { chainId: '999' },
};

const projectName = 'upshift';

// Pools not yet in the APYRegistry but should be tracked
const extraPools = {
    hyperliquid: [
        '0xc061d38903b99aC12713B550C2CB44B221674F94', // hbBTC
    ],
};

const SECONDS_PER_DAY = 86400;
const LOOKBACK_DAYS = 7;
// Registry rates are only used if they were updated within this window
const REGISTRY_MAX_AGE = 30 * SECONDS_PER_DAY;

const convertToAssetsAbi = {
    inputs: [{ type: 'uint256', name: 'shares' }],
    name: 'convertToAssets',
    outputs: [{ type: 'uint256', name: 'assets' }],
    stateMutability: 'view',
    type: 'function',
};

// Batch-fetch 7d share prices for all pools on a chain, used as apyBase fallback when registry has no data
const calcApyBase7dBatch = async (allPools, vaultData, chainKey) => {
    const result = {};
    try {
        const [olderBlock] = await utils.getBlocksByTime(
            [Math.floor(Date.now() / 1000) - LOOKBACK_DAYS * SECONDS_PER_DAY],
            chainKey
        );

        // Batch convertToAssets at current and historical block
        if (allPools.length > 0) {
            const calls = allPools.map(p => ({
                target: p,
                params: [ethers.BigNumber.from(10).pow(vaultData[p].decimals).toString()],
            }));

            const [currentRes, olderRes] = await Promise.all([
                sdk.api.abi.multiCall({ calls, abi: convertToAssetsAbi, chain: chainKey, permitFailure: true }),
                sdk.api.abi.multiCall({ calls, abi: convertToAssetsAbi, chain: chainKey, block: olderBlock, permitFailure: true }),
            ]);

            for (let i = 0; i < allPools.length; i++) {
                const currRaw = currentRes.output[i]?.output;
                const oldRaw = olderRes.output[i]?.output;
                if (!currRaw || !oldRaw) continue;
                const curr = BigInt(currRaw);
                const old = BigInt(oldRaw);
                if (old > 0n && curr > 0n) {
                    // Scale numerator by 1e18 to preserve precision in integer division
                    const SCALE = 10n ** 18n;
                    const ratio = ((curr - old) * SCALE) / old;
                    result[allPools[i]] = Number(ratio) / 1e18 * (365 / LOOKBACK_DAYS) * 100;
                }
            }
        }
    } catch {}
    return result;
};

const getPoolUrl = (pool, chain) =>
    `https://app.upshift.finance/pools/${chainMapping[chain].chainId}/${pool}`;

const getV1VaultPools = async () => {
    const poolInfos = [];
    const getPoolsAbi = abi.find(a => a.name === 'getPools');
    const getPoolInfoAbi = abi.find(a => a.name === 'getPoolInfo');
    const symbolAbi = lendingPoolABI.find(a => a.name === 'symbol');
    const assetAbi = lendingPoolABI.find(a => a.name === 'asset');
    const totalAssetsAbi = lendingPoolABI.find(a => a.name === 'totalAssets');

    for (const [chainKey, config] of Object.entries(chainMapping)) {
        try {
            const registryPools = (await sdk.api.abi.call({
                target: APYRegistry,
                params: [config.chainId],
                abi: getPoolsAbi,
                chain: 'base'
            })).output;

            const allPools = [...new Set([...registryPools, ...(extraPools[chainKey] || [])])];
            if (allPools.length === 0) continue;

            const depositsPausedRes = await sdk.api.abi.multiCall({
                calls: allPools.map(p => ({ target: p })),
                abi: { name: 'depositsPaused', inputs: [], outputs: [{ type: 'bool' }], stateMutability: 'view', type: 'function' },
                chain: chainKey,
                permitFailure: true,
            });
            const depositsPaused = new Set(allPools.filter((_, i) => {
                const res = depositsPausedRes.output[i];
                return res?.success && res.output === true;
            }));

            // Batch on-chain calls
            const [symbolsRes, assetsRes, totalAssetsRes, decimalsRes] = await Promise.all([
                sdk.api.abi.multiCall({ calls: allPools.map(p => ({ target: p })), abi: symbolAbi, chain: chainKey }),
                sdk.api.abi.multiCall({ calls: allPools.map(p => ({ target: p })), abi: assetAbi, chain: chainKey }),
                sdk.api.abi.multiCall({ calls: allPools.map(p => ({ target: p })), abi: totalAssetsAbi, chain: chainKey }),
                sdk.api.abi.multiCall({ calls: allPools.map(p => ({ target: p })), abi: 'erc20:decimals', chain: chainKey }),
            ]);

            // Build vault data map
            const vaultData = {};
            for (let i = 0; i < allPools.length; i++) {
                const addr = allPools[i];
                vaultData[addr] = {
                    symbol: symbolsRes.output[i].output,
                    underlying: assetsRes.output[i].output,
                    totalAssets: totalAssetsRes.output[i].output,
                    decimals: decimalsRes.output[i].output,
                };
            }

            // Batch fetch underlying decimals
            // Native-token sentinels revert on erc20:decimals, so handle them separately
            const NATIVE_DECIMALS = 18;
            const erc20Pools = [];
            for (const p of allPools) {
                if (vaultData[p].underlying.toLowerCase() === nativeToken.toLowerCase()) {
                    vaultData[p].underlyingDecimals = NATIVE_DECIMALS;
                } else {
                    erc20Pools.push(p);
                }
            }
            if (erc20Pools.length > 0) {
                const uDecimalsRes = await sdk.api.abi.multiCall({
                    calls: erc20Pools.map(p => ({ target: vaultData[p].underlying })),
                    abi: 'erc20:decimals',
                    chain: chainKey,
                });
                for (let i = 0; i < erc20Pools.length; i++) {
                    vaultData[erc20Pools[i]].underlyingDecimals = uDecimalsRes.output[i].output;
                }
            }

            // Batch price fetch, APY registry, Merkl rewards, and 7d share prices in parallel
            const allUnderlying = [...new Set(allPools.map(p => vaultData[p].underlying))];

            const [prices, apyRegistryRes, merklRewards, apyBase7dMap] = await Promise.all([
                utils.getPrices(allUnderlying, chainKey),
                sdk.api.abi.multiCall({
                    calls: allPools.map(p => ({ target: APYRegistry, params: [p] })),
                    abi: getPoolInfoAbi,
                    chain: 'base',
                    permitFailure: true,
                }),
                getMerklRewardsForChain(allPools, chainKey),
                calcApyBase7dBatch(allPools, vaultData, chainKey),
            ]);

            // Build pool results
            for (let i = 0; i < allPools.length; i++) {
                const addr = allPools[i];
                const data = vaultData[addr];
                const registryEntry = apyRegistryRes.output[i];
                const registryInfo =
                    Number(registryEntry?.output?.updatedAt) >= Date.now() / 1000 - REGISTRY_MAX_AGE
                        ? registryEntry.output
                        : null;

                const underlyingPrice = prices.pricesByAddress[data.underlying.toLowerCase()];
                if (!underlyingPrice) continue;

                const tvlUsd = Number(ethers.utils.formatUnits(data.totalAssets, data.underlyingDecimals)) * underlyingPrice;

                let apyBase = registryInfo ? registryInfo.apyBase / 100 : 0;
                const apyReward = registryInfo ? registryInfo.apyReward / 100 : 0;
                // Fallback: use 7d share price APY when registry has no fresh data
                if (apyBase === 0 && apyReward === 0 && apyBase7dMap[addr]) {
                    apyBase = apyBase7dMap[addr];
                }

                const result = {
                    pool: `${addr}-${utils.formatChain(chainKey)}`,
                    chain: utils.formatChain(chainKey),
                    project: projectName,
                    symbol: data.symbol,
                    tvlUsd,
                    apyBase,
                    underlyingTokens: [data.underlying],
                    url: getPoolUrl(addr, chainKey),
                    frozen: depositsPaused.has(addr),
                };

                if (apyReward > 0 && registryInfo) {
                    const rewardToken = registryInfo.rewardToken === nativeToken
                        ? ethers.constants.AddressZero
                        : registryInfo.rewardToken;
                    result.apyReward = apyReward;
                    result.rewardTokens = [rewardToken];
                }

                // Add Merkl rewards if available and not already set
                if (!result.apyReward) {
                    const rewards = merklRewards[addr.toLowerCase()];
                    if (rewards?.apyReward > 0) {
                        result.apyReward = rewards.apyReward;
                        result.rewardTokens = rewards.rewardTokens;
                    }
                }

                poolInfos.push(result);
            }
        } catch (e) {
            console.log(`Error processing chain ${chainKey}:`, e.message);
        }
    }

    return poolInfos.filter(p => utils.keepFinite(p));
};

const apy = async () => {
    return (await Promise.all([getV1VaultPools(), getV2VaultPools()])).flat();
};
module.exports = {
    protocolId: '5460',
    timetravel: false,
    apy,
    url: 'https://www.upshift.finance/'
};
