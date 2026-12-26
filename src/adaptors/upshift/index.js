const lendingPoolABI = require('./lending-pool.json');
const sdk = require('@defillama/sdk');
const ethers = require('ethers');
const utils = require('../utils');
const abi = require('./abi')
const { getMerklRewardsForChain } = require('../merkl/merkl-by-identifier');

const APYRegistry = "0x3161676467636Ce9027AC16268Fd351861b052b4";
const nativeToken = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";

const chainMapping = {
    ethereum: { chainId: '1' },
    avax: { chainId: '43114' },
    base: { chainId: '8453' },
    hyperliquid: { chainId: '999' },
    monad: { chainId: '143' },
};

const projectName = 'upshift';

// Pools not yet in the APYRegistry but should be tracked
const extraPools = {
    hyperliquid: [
        '0xc061d38903b99aC12713B550C2CB44B221674F94', // hbBTC
    ],
    monad: [
        '0x36eDbF0C834591BFdfCaC0Ef9605528c75c406aA', // earnAUSD
        '0x5E7568bf8DF8792aE467eCf5638d7c4D18A1881C', // earnMON
        '0x42B3b62a6685E3a3F93483715Ef4300f5E7336CC', // earnAUSDloop
    ],
};

// Vaults with non-standard interfaces (e.g. transparent proxies where ERC20 reverts)
const customVaults = {
    '0x36eDbF0C834591BFdfCaC0Ef9605528c75c406aA': {
        symbol: 'earnAUSD',
        decimals: 6,
        underlying: '0x00000000eFE302BEAA2b3e6e1b18d08D69a9012a', // AUSD
        underlyingDecimals: 6,
        totalAssetsAbi: { inputs: [], name: 'getTotalAssets', outputs: [{ type: 'uint256' }], stateMutability: 'view', type: 'function' },
        sharePriceAbi: { inputs: [], name: 'getSharePrice', outputs: [{ type: 'uint256' }], stateMutability: 'view', type: 'function' },
        merklIdentifier: '0x103222f020e98Bba0AD9809A011FDF8e6F067496', // lpTokenAddress used by Merkl
    },
    '0x5E7568bf8DF8792aE467eCf5638d7c4D18A1881C': {
        symbol: 'earnMON',
        decimals: 18,
        underlying: '0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A', // WMON
        underlyingDecimals: 18,
        totalAssetsAbi: { inputs: [], name: 'getTotalAssets', outputs: [{ type: 'uint256' }], stateMutability: 'view', type: 'function' },
        sharePriceAbi: { inputs: [], name: 'getSharePrice', outputs: [{ type: 'uint256' }], stateMutability: 'view', type: 'function' },
        merklIdentifier: '0x8FA1365f6E39B7404737721a356B1d4a7b11cA7D', // lpTokenAddress used by Merkl
    },
    '0x42B3b62a6685E3a3F93483715Ef4300f5E7336CC': {
        symbol: 'earnAUSDloop',
        decimals: 6,
        underlying: '0x754704Bc059F8C67012fEd69BC8A327a5aafb603', // USDC
        underlyingDecimals: 6,
        totalAssetsAbi: { inputs: [], name: 'getTotalAssets', outputs: [{ type: 'uint256' }], stateMutability: 'view', type: 'function' },
        sharePriceAbi: { inputs: [], name: 'getSharePrice', outputs: [{ type: 'uint256' }], stateMutability: 'view', type: 'function' },
        merklIdentifier: '0xEA7e0955D410C5BA9dAc457539EF0FA53a1399Ed', // lpTokenAddress used by Merkl
    },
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

const SHARE_PRICE_SCALE = 10n ** 18n;

const annualizeSharePriceGrowth = (curr, old) => {
    if (old <= 0n || curr <= 0n) return null;
    const growth = Number(((curr - old) * SHARE_PRICE_SCALE) / old) / 1e18;
    const apy = (Math.pow(1 + growth, 365 / LOOKBACK_DAYS) - 1) * 100;
    return Number.isFinite(apy) ? apy : null;
};

// Batch-fetch 7d share prices for all pools on a chain, used as apyBase fallback when registry has no data
const calcApyBase7dBatch = async (standardPools, customPoolAddrs, vaultData, chainKey) => {
    const result = {};
    try {
        const dayStart = Math.floor(Date.now() / 1000 / SECONDS_PER_DAY) * SECONDS_PER_DAY;
        const [currentBlock, olderBlock] = await utils.getBlocksByTime(
            [dayStart, dayStart - LOOKBACK_DAYS * SECONDS_PER_DAY],
            chainKey
        );

        // Standard vaults: batch convertToAssets at current and historical block
        if (standardPools.length > 0) {
            const calls = standardPools.map(p => ({
                target: p,
                params: [ethers.BigNumber.from(10).pow(vaultData[p].decimals).toString()],
            }));

            const [currentRes, olderRes] = await Promise.all([
                sdk.api.abi.multiCall({ calls, abi: convertToAssetsAbi, chain: chainKey, block: currentBlock, permitFailure: true }),
                sdk.api.abi.multiCall({ calls, abi: convertToAssetsAbi, chain: chainKey, block: olderBlock, permitFailure: true }),
            ]);

            for (let i = 0; i < standardPools.length; i++) {
                const currRaw = currentRes.output[i]?.output;
                const oldRaw = olderRes.output[i]?.output;
                if (!currRaw || !oldRaw) continue;
                const curr = BigInt(currRaw);
                const old = BigInt(oldRaw);
                if (old > 0n && curr > 0n) {
                    const apy = annualizeSharePriceGrowth(curr, old);
                    if (apy !== null) result[standardPools[i]] = apy;
                }
            }
        }

        // Custom vaults: individual calls with their custom sharePriceAbi
        for (const addr of customPoolAddrs) {
            const cv = customVaults[addr];
            if (!cv.sharePriceAbi) continue;
            try {
                const [curr, old] = await Promise.all([
                    sdk.api.abi.call({ target: addr, abi: cv.sharePriceAbi, chain: chainKey, block: currentBlock }),
                    sdk.api.abi.call({ target: addr, abi: cv.sharePriceAbi, chain: chainKey, block: olderBlock }),
                ]);
                const currRaw = curr.output;
                const oldRaw = old.output;
                if (!currRaw || !oldRaw) {
                    console.log(`Custom vault ${addr}: missing share price output (curr=${currRaw}, old=${oldRaw})`);
                    continue;
                }
                const currVal = BigInt(currRaw);
                const oldVal = BigInt(oldRaw);
                if (oldVal > 0n && currVal > 0n) {
                    const apy = annualizeSharePriceGrowth(currVal, oldVal);
                    if (apy !== null) {
                        result[addr] = apy;
                    } else {
                        console.log(`Custom vault ${addr}: non-finite APY (curr=${currRaw}, old=${oldRaw})`);
                    }
                }
            } catch (e) {
                console.log(`Custom vault ${addr} share price error: ${e.message}`);
            }
        }
    } catch {}
    return result;
};

const getPoolUrl = (pool, chain) =>
    `https://app.upshift.finance/pools/${chainMapping[chain].chainId}/${pool}`;

const getApy = async () => {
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

            // Separate standard and custom vaults
            const standardPools = allPools.filter(p => !customVaults[p]);
            const customPoolAddrs = allPools.filter(p => customVaults[p]);

            // Batch on-chain calls for standard vaults
            const [symbolsRes, assetsRes, totalAssetsRes, decimalsRes] = standardPools.length > 0
                ? await Promise.all([
                    sdk.api.abi.multiCall({ calls: standardPools.map(p => ({ target: p })), abi: symbolAbi, chain: chainKey }),
                    sdk.api.abi.multiCall({ calls: standardPools.map(p => ({ target: p })), abi: assetAbi, chain: chainKey }),
                    sdk.api.abi.multiCall({ calls: standardPools.map(p => ({ target: p })), abi: totalAssetsAbi, chain: chainKey }),
                    sdk.api.abi.multiCall({ calls: standardPools.map(p => ({ target: p })), abi: 'erc20:decimals', chain: chainKey }),
                ])
                : [{ output: [] }, { output: [] }, { output: [] }, { output: [] }];

            // Build vault data map
            const vaultData = {};
            for (let i = 0; i < standardPools.length; i++) {
                const addr = standardPools[i];
                vaultData[addr] = {
                    symbol: symbolsRes.output[i].output,
                    underlying: assetsRes.output[i].output,
                    totalAssets: totalAssetsRes.output[i].output,
                    decimals: decimalsRes.output[i].output,
                };
            }

            // Fetch custom vault totalAssets
            for (const addr of customPoolAddrs) {
                const cv = customVaults[addr];
                const totalAsset = (await sdk.api.abi.call({
                    target: addr, abi: cv.totalAssetsAbi, chain: chainKey,
                }))?.output;
                vaultData[addr] = {
                    symbol: cv.symbol,
                    underlying: cv.underlying,
                    totalAssets: totalAsset,
                    decimals: cv.decimals,
                    underlyingDecimals: cv.underlyingDecimals,
                };
            }

            // Batch fetch underlying decimals for standard vaults
            // Native-token sentinels revert on erc20:decimals, so handle them separately
            const NATIVE_DECIMALS = 18;
            const erc20Pools = [];
            for (const p of standardPools) {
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
            const merklIdentifiers = allPools.map(p => customVaults[p]?.merklIdentifier || p);

            const [prices, apyRegistryRes, merklRewards, apyBase7dMap] = await Promise.all([
                utils.getPrices(allUnderlying, chainKey),
                sdk.api.abi.multiCall({
                    calls: allPools.map(p => ({ target: APYRegistry, params: [p] })),
                    abi: getPoolInfoAbi,
                    chain: 'base',
                    permitFailure: true,
                }),
                getMerklRewardsForChain(merklIdentifiers, chainKey),
                calcApyBase7dBatch(standardPools, customPoolAddrs, vaultData, chainKey),
            ]);

            // Build pool results
            for (let i = 0; i < allPools.length; i++) {
                const addr = allPools[i];
                const data = vaultData[addr];
                const custom = customVaults[addr];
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
                    const rewards = merklRewards[merklIdentifiers[i].toLowerCase()];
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

module.exports = {
  protocolId: '5460',
    timetravel: false,
    apy: getApy,
    url: 'https://www.upshift.finance/'
};
