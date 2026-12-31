const sdk = require('@defillama/sdk');
const bn = require('bignumber.js');
const { utils: ethersUtils } = require('ethers');

const bunniLensAbi = require('./bunniLens.json');
const v3PoolAbi = require('./v3PoolAbi.json');
const bunniHubAbi = require('./bunniHub.json');
const abiMcV3 = require('./masterchefv3.json');

const bunniLens = '0x3ceb26bb6ad94f2dfdd98f10cb4d6caf02bec9dc';
const newBunniLens = '0xf71e5E59f762B1D13e3797D24Bf0C8986A05b621';
const bunniHub = '0xdc53487e2a6ef468260bc938f645f84caaccac6f';
const newBunniHub = '0xd1Fac4F51457E4a6D35BdC7311718e5D6de92BB9';

const FACTORY = '0x0fd83557b2be93617c9c1c1b6fd549401c74558c';
const FACTORY_FROM_BLOCK = 7150708;
const FACTORY_CACHE_KEY = `tvl-adapter-cache/cache/logs/base/${FACTORY}.json`;
const POOL_CREATED_EVENT =
  'event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)';
const SWAP_EVENT =
  'event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)';
const SLOT0_ABI =
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)';

const poolCreatedInterface = new ethersUtils.Interface([POOL_CREATED_EVENT]);
const swapInterface = new ethersUtils.Interface([SWAP_EVENT]);

const BASE_CORE_ASSETS = new Set([
  '0x4200000000000000000000000000000000000006',
  '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  '0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca',
  '0x50c5725949a6f0c72e6c4a641f24049a917db0cb',
  '0xfde4c96c8593536e31f229ea8f37b2ada2699bb2',
  '0x2ae3f1ec7f1f5012cfeab0185bfc7aa3cf0dec22',
  '0xc1cba3fcea344f92d9239c08c0568f6f2f0ee452',
  '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf',
  '0x60a3e35cc302bfa44cb288bc5a4f316fdb1adb42',
]);

const tokenCache = {};

const absBigInt = (value) => {
  const big = BigInt(value);
  return big < 0n ? -big : big;
};

const decodePoolCreatedLog = (log) => {
  const args = log.args ||
    poolCreatedInterface.parseLog({
      topics: log.topics?.length
        ? log.topics
        : [log.topic0, log.topic1, log.topic2, log.topic3].filter(Boolean),
      data: log.data,
    })?.args;
  if (!args) return null;
  return {
    pool: String(args.pool).toLowerCase(),
    token0: String(args.token0).toLowerCase(),
    token1: String(args.token1).toLowerCase(),
    fee: Number(args.fee),
  };
};

const getAllPools = async () => {
  const poolsByAddress = new Map();
  const addLog = (log) => {
    try {
      const pool = decodePoolCreatedLog(log);
      if (pool) poolsByAddress.set(pool.pool, pool);
    } catch {}
  };

  let maxBlock = FACTORY_FROM_BLOCK - 1;
  try {
    const cached = await sdk.cache.readCache(FACTORY_CACHE_KEY, {
      readFromR2Cache: true,
    });
    const cachedLogs = Array.isArray(cached) ? cached : cached?.logs || [];
    for (const log of cachedLogs) {
      addLog(log);
      const block = Number(log.blockNumber ?? log.block_number);
      if (Number.isFinite(block) && block > maxBlock) maxBlock = block;
    }
  } catch {}

  const latestBlock = await sdk.blocks.getBlockNumber('base');
  const needFullScan = poolsByAddress.size === 0;
  const fromBlock = needFullScan ? FACTORY_FROM_BLOCK : maxBlock + 1;

  if (fromBlock <= latestBlock) {
    try {
      const logs = await sdk.getEventLogs({
        chain: 'base',
        target: FACTORY,
        fromBlock,
        toBlock: latestBlock,
        topics: [poolCreatedInterface.getEventTopic('PoolCreated')],
        eventAbi: POOL_CREATED_EVENT,
        onlyArgs: false,
        skipCache: true,
      });
      for (const log of logs) addLog(log);
    } catch (e) {
      if (needFullScan) throw e;
      console.log(
        'Could not fetch new Alien Base V3 pools; using cached pool list:',
        e.message
      );
    }
  }

  if (!poolsByAddress.size) {
    throw new Error('Alien Base V3 factory returned no pools');
  }

  return [...poolsByAddress.values()];
};

const getPoolsWithState = async (pools) => {
  const api = new sdk.ChainApi({ chain: 'base' });
  const poolAddresses = pools.map((p) => p.pool);
  const tokens = [...new Set(pools.flatMap((p) => [p.token0, p.token1]))];

  const [reserve0Raw, reserve1Raw, liquidities, slots, decimals, symbols] =
    await Promise.all([
      api.multiCall({
        abi: 'erc20:balanceOf',
        calls: pools.map((p) => ({ target: p.token0, params: [p.pool] })),
        permitFailure: true,
      }),
      api.multiCall({
        abi: 'erc20:balanceOf',
        calls: pools.map((p) => ({ target: p.token1, params: [p.pool] })),
        permitFailure: true,
      }),
      api.multiCall({
        abi: 'uint128:liquidity',
        calls: poolAddresses,
        permitFailure: true,
      }),
      api.multiCall({
        abi: SLOT0_ABI,
        calls: poolAddresses,
        permitFailure: true,
      }),
      api.multiCall({
        abi: 'erc20:decimals',
        calls: tokens,
        permitFailure: true,
      }),
      api.multiCall({
        abi: 'erc20:symbol',
        calls: tokens,
        permitFailure: true,
      }),
    ]);

  const tokenMeta = new Map();
  tokens.forEach((token, index) => {
    const tokenDecimals = Number(decimals[index]);
    tokenMeta.set(token, {
      decimals: Number.isFinite(tokenDecimals) ? tokenDecimals : 18,
      symbol: symbols[index] != null ? String(symbols[index]) : '',
    });
  });

  return pools.map((p, index) => {
    const meta0 = tokenMeta.get(p.token0);
    const meta1 = tokenMeta.get(p.token1);
    const reserve0 =
      reserve0Raw[index] != null
        ? Number(reserve0Raw[index]) / 10 ** meta0.decimals
        : 0;
    const reserve1 =
      reserve1Raw[index] != null
        ? Number(reserve1Raw[index]) / 10 ** meta1.decimals
        : 0;
    const liquidity = liquidities[index];
    const slot0 = slots[index];
    const rawFeeProtocol = Number(slot0?.feeProtocol ?? slot0?.[5] ?? 0);
    const feeProtocol0 = (rawFeeProtocol & 0x0f) / 4;
    const feeProtocol1 = ((rawFeeProtocol >> 4) & 0x0f) / 4;
    const feeProtocol =
      rawFeeProtocol === 0
        ? 0
        : Math.round(feeProtocol0 * 10000) +
          (Math.round(feeProtocol1 * 10000) << 16);

    let liquidityValue = 0;
    if (liquidity != null && Number(liquidity) !== 0) {
      liquidityValue = String(liquidity);
    }

    return {
      id: p.pool,
      pool: p.pool,
      token0: { id: p.token0, symbol: meta0.symbol, decimals: meta0.decimals },
      token1: { id: p.token1, symbol: meta1.symbol, decimals: meta1.decimals },
      reserve0,
      reserve1,
      feeTier: String(p.fee),
      liquidity: liquidityValue,
      feeProtocol,
    };
  });
};

const getPoolVolumes = async (pools) => {
  const volumes = {};
  for (const p of pools) volumes[p.pool] = { volumeUSD1d: 0, volumeUSD7d: 0 };
  if (!pools.length) return volumes;

  const now = Math.floor(Date.now() / 1000);
  const latestBlock = await sdk.blocks.getBlockNumber('base');
  const [from1d, from7d] = await Promise.all([
    sdk.blocks.getBlockNumber('base', now - 86400),
    sdk.blocks.getBlockNumber('base', now - 604800),
  ]);

  const poolByAddress = new Map(pools.map((p) => [p.pool, p]));
  const logs = await sdk.getEventLogs({
    chain: 'base',
    targets: [...poolByAddress.keys()],
    fromBlock: from7d,
    toBlock: latestBlock,
    topics: [swapInterface.getEventTopic('Swap')],
    eventAbi: SWAP_EVENT,
    onlyArgs: false,
    flatten: true,
    skipCache: true,
  });

  for (const log of logs) {
    const poolAddress = String(log.address || log.source || '').toLowerCase();
    const pool = poolByAddress.get(poolAddress);
    if (!pool) continue;

    const args = log.args ||
      swapInterface.parseLog({
        topics: log.topics?.length
          ? log.topics
          : [log.topic0, log.topic1, log.topic2, log.topic3].filter(Boolean),
        data: log.data,
      })?.args;
    if (!args) continue;

    const amount0 = absBigInt(args[2]);
    const amount1 = absBigInt(args[3]);
    const price0 = pool.price0;
    const price1 = pool.price1;
    const useToken0 = BASE_CORE_ASSETS.has(pool.token0.id);
    let usd;
    if (useToken0 && Number.isFinite(price0)) {
      usd = (Number(amount0) / 10 ** pool.token0.decimals) * price0;
    } else if (Number.isFinite(price1)) {
      usd = (Number(amount1) / 10 ** pool.token1.decimals) * price1;
    } else if (Number.isFinite(price0)) {
      usd = (Number(amount0) / 10 ** pool.token0.decimals) * price0;
    } else {
      usd = 0;
    }
    if (!Number.isFinite(usd)) continue;

    const block = Number(log.blockNumber ?? log.block_number);
    const volume = volumes[poolAddress];
    volume.volumeUSD7d += usd;
    if (block >= from1d) volume.volumeUSD1d += usd;
  }

  return volumes;
};

const getTokenDecimals = async (tokenAddress, chain) => {
  if (tokenCache[tokenAddress]) {
    return tokenCache[tokenAddress].decimals;
  }

  const erc20Abi = [
    {
      constant: true,
      inputs: [],
      name: 'decimals',
      outputs: [{ name: '', type: 'uint8' }],
      payable: false,
      stateMutability: 'view',
      type: 'function',
    },
  ];

  try {
    const decimals = await sdk.api.abi.call({
      abi: erc20Abi.find((m) => m.name === 'decimals'),
      target: tokenAddress,
      chain,
    });

    tokenCache[tokenAddress] = { decimals: decimals.output };

    return decimals.output;
  } catch (err) {
    console.log(`Error fetching decimals for token ${tokenAddress}:`, err);
    return 18;
  }
};

const getTokensForPool = async (poolAddress, chain) => {
  try {
    const [token0Address, token1Address] = await Promise.all([
      sdk.api.abi.call({
        abi: v3PoolAbi.find((m) => m.name === 'token0'),
        target: poolAddress,
        chain,
      }),
      sdk.api.abi.call({
        abi: v3PoolAbi.find((m) => m.name === 'token1'),
        target: poolAddress,
        chain,
      }),
    ]);

    const [token0Decimals, token1Decimals] = await Promise.all([
      getTokenDecimals(token0Address.output, chain),
      getTokenDecimals(token1Address.output, chain),
    ]);

    return {
      token0: { address: token0Address.output, decimals: token0Decimals },
      token1: { address: token1Address.output, decimals: token1Decimals },
    };
  } catch (err) {
    console.log(`Error fetching tokens for pool ${poolAddress}:`, err);
    return null;
  }
};

const getBunniVaultsForPool = async (poolAddress) => {
  const getBunniVaults = async (poolAddress) => {
    return sdk.api.abi.call({
      abi: bunniLensAbi.find((m) => m.name === 'getBunniVaults'),
      target: bunniLens,
      params: [poolAddress],
      chain: 'base',
    });
  };

  const getNewBunniVaults = async (poolAddress) => {
    return sdk.api.abi.call({
      abi: bunniLensAbi.find((m) => m.name === 'getBunniVaults'),
      target: newBunniLens,
      params: [poolAddress],
      chain: 'base',
    });
  };

  try {
    const [result, newResult] = await Promise.all([
      getBunniVaults(poolAddress),
      getNewBunniVaults(poolAddress),
    ]);

    return [
      ...result.output.keys.map((vault, i) => ({
        poolAddress,
        bunniToken: result.output.tokens[i],
        tickLower: vault[1],
        tickUpper: vault[2],
        isNew: false,
      })),
      ...newResult.output.keys.map((vault, i) => ({
        poolAddress,
        bunniToken: newResult.output.tokens[i],
        tickLower: vault[1],
        tickUpper: vault[2],
        isNew: true,
      })),
    ];
  } catch (err) {
    console.log(`Error fetching bunniVaults for pool ${poolAddress}:`, err);
    return [];
  }
};

const getPricePerFullShare = async (bunniVault) => {
  try {
    const result = await sdk.api.abi.call({
      abi: bunniLensAbi.find((m) => m.name === 'pricePerFullShare'),
      target: bunniVault?.isNew ? newBunniLens : bunniLens,
      params: [
        {
          pool: bunniVault.poolAddress,
          tickLower: bunniVault.tickLower,
          tickUpper: bunniVault.tickUpper,
        },
      ],
      chain: 'base',
    });

    const liquidity = result.output.liquidity;
    const amount0 = result.output.amount0;
    const amount1 = result.output.amount1;

    return { liquidity, amount0, amount1 };
  } catch (err) {
    console.log(`Error fetching price per full share for bunniVault ${bunniVault.poolAddress}:`, err);
    return null;
  }
};

const getProtocolFee = async () => {
  try {
    const [protocolFee, newPprotocolFee] = await Promise.all([
      sdk.api.abi.call({
        abi: bunniHubAbi.find((m) => m.name === 'protocolFee'),
        target: bunniHub,
        chain: 'base',
      }),
      sdk.api.abi.call({
        abi: bunniHubAbi.find((m) => m.name === 'protocolFee'),
        target: newBunniHub,
        chain: 'base',
      }),
    ]);
    return { protocolFee: protocolFee.output / 1e18, newProtocolFee: newPprotocolFee.output / 1e18 };
  } catch (err) {
    console.log('Error fetching protocol fee:', err);
    return 0;
  }
};

const getPoolData = async (poolAddress, chain) => {
  try {
    const slot0Call = sdk.api.abi.call({
      target: poolAddress,
      abi: v3PoolAbi.find((m) => m.name === 'slot0'),
      chain,
    });

    const feeCall = sdk.api.abi.call({
      target: poolAddress,
      abi: v3PoolAbi.find((m) => m.name === 'fee'),
      chain,
    });

    const liquidityCall = sdk.api.abi.call({
      target: poolAddress,
      abi: v3PoolAbi.find((m) => m.name === 'liquidity'),
      chain,
    });

    const [slot0Result, feeResult, liquidityResult] = await Promise.all([slot0Call, feeCall, liquidityCall]);

    const slot0 = slot0Result?.output || null;
    const fee = feeResult?.output || null;
    const liquidity = liquidityResult?.output || null;

    return {
      slot0,
      fee,
      liquidity,
    };
  } catch (err) {
    console.log(`Error fetching pool data for ${poolAddress}:`, err);
    return null;
  }
};

const getTotalSupply = async (bunniToken, chain) => {
  try {
    const totalSupply = await sdk.api.abi.call({
      abi: 'erc20:totalSupply',
      target: bunniToken,
      chain,
    });

    return totalSupply.output;
  } catch (err) {
    console.log(`Error fetching total supply for bunniToken ${bunniToken}:`, err);
    return 0;
  }
};

const getReservesForBunniVault = async (bunniVault, token0Decimals, token1Decimals) => {

    const getReserves = async (pool, tickLower, tickUpper) => {
      return sdk.api.abi.call({
        abi: bunniLensAbi.find((m) => m.name === 'getReserves'),
        target: bunniVault?.isNew ? newBunniLens : bunniLens,
        params: [{ pool, tickLower, tickUpper }],
        chain: 'base'
      });
    };
  
    try {
      const result = await getReserves(bunniVault.poolAddress, bunniVault.tickLower, bunniVault.tickUpper);
      const reserve0 = result.output.reserve0 / Math.pow(10, token0Decimals);
      const reserve1 = result.output.reserve1 / Math.pow(10, token1Decimals);
      
      return { reserve0, reserve1 };
    } catch (err) {
      console.log(`Error fetching reserves for bunniVault ${bunniVault.poolAddress}`, err);
      return null;
    }
  };

module.exports = {
  getTokenDecimals,
  getTokensForPool,
  getBunniVaultsForPool,
  getPricePerFullShare,
  getReservesForBunniVault,
  getProtocolFee,
  getPoolData,
  getTotalSupply,
  getAllPools,
  getPoolsWithState,
  getPoolVolumes,
};
