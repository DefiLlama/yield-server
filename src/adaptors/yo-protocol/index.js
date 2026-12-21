const axios = require('axios');
const { formatChain, getPrices, getERC4626Info } = require('../utils');

const PROJECT_NAME = 'yo-protocol';
const API_URL = 'https://api-v2.yo.xyz/v1/vaults';

const CHAIN_NAMES = {
  1: 'ethereum',
  8453: 'base',
  42161: 'arbitrum',
};

const getEvmPools = async () => {
  const response = await axios.get(API_URL);
  const vaults = response.data?.vaults ?? [];

  const vaultsByChain = [];
  for (const vault of vaults) {
    const rawApy = vault.stats?.apy1d;
    if (rawApy == null) continue;

    const apyBase = Number(rawApy) * 100;
    if (!Number.isFinite(apyBase)) continue;

    for (const chain of vault.chains ?? []) {
      const chainName = CHAIN_NAMES[chain.chainId];
      const base = chain.assets?.base;
      const share = chain.assets?.share;
      if (!chainName || !base?.address || !share?.address) continue;

      vaultsByChain.push({
        vault,
        chainName,
        role: chain.role,
        vaultAddress: share.address,
        assetAddress: base.address,
        assetSymbol: base.symbol,
        assetDecimals: base.decimals,
        apyBase,
      });
    }
  }

  // Fetch prices per chain to avoid address collisions across chains
  const chainGroups = {};
  for (const entry of vaultsByChain) {
    if (!chainGroups[entry.chainName]) {
      chainGroups[entry.chainName] = new Set();
    }
    chainGroups[entry.chainName].add(entry.assetAddress);
  }

  const pricesByKey = {};
  const priceResults = await Promise.allSettled(
    Object.entries(chainGroups).map(async ([chain, addresses]) => {
      const { pricesByAddress } = await getPrices([...addresses], chain);
      return { chain, pricesByAddress };
    })
  );
  for (const result of priceResults) {
    if (result.status !== 'fulfilled') continue;
    const { chain, pricesByAddress } = result.value;
    for (const [address, price] of Object.entries(pricesByAddress)) {
      pricesByKey[`${chain}:${address}`.toLowerCase()] = price;
    }
  }

  const tvls = await Promise.allSettled(
    vaultsByChain.map((entry) =>
      getERC4626Info(entry.vaultAddress.toLowerCase(), entry.chainName)
    )
  );

  const tvlByKey = {};
  const pricePerShareByKey = {};
  tvls.forEach((result, i) => {
    if (result.status === 'fulfilled') {
      const entry = vaultsByChain[i];
      const key = `${entry.vaultAddress}-${entry.chainName}`.toLowerCase();
      tvlByKey[key] = result.value.tvl;
      pricePerShareByKey[key] = result.value.pricePerShare;
    }
  });

  const pools = [];
  for (const entry of vaultsByChain) {
    const key = `${entry.vaultAddress}-${entry.chainName}`.toLowerCase();

    const price =
      pricesByKey[`${entry.chainName}:${entry.assetAddress}`.toLowerCase()];
    if (tvlByKey[key] == null || price == null) continue;

    const normalizedTvl = tvlByKey[key] / 10 ** entry.assetDecimals;

    const tvlUsd = normalizedTvl * Number(price);

    // Preserve original pool IDs for existing primary pools to avoid losing historical data
    const poolId = entry.role === 'settlement' ? entry.vaultAddress : key;

    const pool = {
      pool: poolId,
      chain: formatChain(entry.chainName),
      poolMeta: entry.vault.name,
      project: PROJECT_NAME,
      symbol: entry.assetSymbol,
      tvlUsd: tvlUsd,
      apyBase: entry.apyBase,
      pricePerShare: pricePerShareByKey[key],
      underlyingTokens: [entry.assetAddress],
      url: `https://app.yo.xyz/vault/${entry.chainName}/${entry.vaultAddress}`,
    };

    pools.push(pool);
  }

  return pools;
};

const apy = async () => {
  return getEvmPools();
};

module.exports = { protocolId: '5915', apy };
