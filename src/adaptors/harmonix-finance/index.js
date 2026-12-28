const axios = require('axios');
const sdk = require('@defillama/sdk');
const utils = require('../utils')

// ABI for totalValueLocked function
const totalValueLockedABI = {
  "inputs": [],
  "name": "totalValueLocked",
  "outputs": [
    {
      "internalType": "uint256",
      "name": "",
      "type": "uint256"
    }
  ],
  "stateMutability": "view",
  "type": "function"
};

// Mapping of chain names to chain IDs
const chains = {
  ethereum: 'ethereum',
  arbitrum_one: 'arbitrum',
  hyperevm: 'hyperliquid',
  base: 'base',
};

const getTvl = async (contractAddress, chain) => {
  try {
    const tvl = await sdk.api.abi.call({
      target: contractAddress,
      abi: totalValueLockedABI,
      chain
    });
    return tvl.output;
  } catch (error) {
    throw new Error(`Failed to fetch TVL from contract ${contractAddress} on chain ${chain} : ${error.message}`);
  }
};

const assets = {
  arbitrum: {
    eth: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
    wbtc: '0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f',
    rseth: '0x4186BFC76E2E237523CBC30FD220FE055156b41F',
    link: '0xf97f4df75117a78c1A5a0DBb814Af92458539FB4',
    uni: '0xfa7f8980b0f1e64a2062791cc3b0871572f1f7f0',
    usdc: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
  },
  ethereum: {
    eth: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
    rseth: '0xA1290d69c65A6Fe4DF752f95823fae25cB99e5A7',
  },
  hyperliquid: {
    hype: '0x5555555555555555555555555555555555555555',
    khype: '0xfD739d4e423301CE9385c1fb8850539D657C296D',
    usdc: '0xb88339CB7199b77E23DB6E890353E22632Ba630f',
  },
  base: {
    usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  }
};

// ERC4626 vaults on hyperliquid: the API stopped updating their apy and price_per_share on 2026-09-09
const erc4626Vaults = [
  '0xfde5b0626fc80e36885e2fa9cd5ad9d7768d725c', // HYPE
  '0x1368ee9d1212ae5b26ff166049220051a9eebc42', // kHYPE
];
const APY_WINDOW_DAYS = 30;

// share price growth in the vault's own asset, so kHYPE staking yield is not included
const getSharePriceApy = async (vault, chain) => {
  const now = Math.floor(Date.now() / 1000);
  const blocks = await utils.getBlocksByTime(
    [now, now - APY_WINDOW_DAYS * 86400],
    chain
  );
  const [priceNow, pricePast] = await Promise.all(
    blocks.map((block) =>
      sdk.api.abi.call({
        target: vault,
        abi: 'function convertToAssets(uint256) view returns (uint256)',
        params: ['1000000000000000000'],
        chain,
        block,
      })
    )
  );
  return (
    ((priceNow.output / pricePast.output) ** (365 / APY_WINDOW_DAYS) - 1) * 100
  );
};

const getApy = async () => {
  const response = await axios.get('https://api.harmonix.fi/api/v1/vaults/', {
    headers: {
      'accept': 'application/json'
    }
  });

  const pools = await Promise.all(response.data.map(async vault => {
    return Promise.allSettled(vault.vaults.map(async v => {
      const chainId = chains[v.network_chain];
      let tvlUsd = 0

      if (chainId === 'hyperliquid') {
        const token = assets[chainId]?.[v.vault_currency?.toLowerCase()];
        if (!token)
          throw new Error(
            `harmonix-finance: no ${v.vault_currency} address on ${chainId}`
          );
        const tokenKey = `${chainId}:${token}`;
        const priceData = await axios.get(
          utils.getPriceApiUrl(`/prices/current/${tokenKey}`)
        );
        const tokenPrice = priceData.data.coins[tokenKey]?.price;
        if (!tokenPrice)
          throw new Error(
            `harmonix-finance: no price for ${v.vault_currency} on ${chainId}`
          );
        tvlUsd = v.tvl * tokenPrice;
      }
      else {
        const tvl = await getTvl(v.contract_address, chainId);
        tvlUsd = tvl; // Default to the fetched TVL
        // Convert TVL to USDC if vault_currency is not USDC
        if (v.vault_currency !== 'USDC') {
          const tokenKey = `${chainId}:${assets[chainId][v.vault_currency.toLowerCase()]}`
          const priceData = await axios.get(utils.getPriceApiUrl(`/prices/current/${tokenKey}`));
          const tokenPrice = priceData.data.coins[`${tokenKey}`]?.price;
          if (tokenPrice) {
            if (v.vault_currency === 'ETH') {
              tvlUsd = (tvl / 1e18) * tokenPrice;
            } else if (v.vault_currency === 'WBTC') {
              tvlUsd = (tvl / 1e8) * tokenPrice;
            } else {
              tvlUsd = (tvl / 1e6) * tokenPrice;
            }
          } else {
            throw new Error(`Price for ${v.vault_currency} not found.`);
          }
        }
        else {
          tvlUsd /= 1e6
        }  
      }

      const apyBase = erc4626Vaults.includes(v.contract_address.toLowerCase())
        ? await getSharePriceApy(v.contract_address, chainId)
        : v.apy;

      return {
        pool: v.contract_address, // unique identifier for the pool
        chain: chainId || null, // map chain name to chain ID
        project: 'harmonix-finance', // project slug
        symbol: v.vault_currency,
        tvlUsd, // total value locked in USD
        apyBase,
        apyReward: 0, // hardcoded for now
        rewardTokens: [], // hardcoded for now
        url: `https://app.harmonix.fi/vaults/${v.slug}`, // URL to the vault
        underlyingTokens: assets[chainId]?.[v.underlying_asset?.toLowerCase()]
          ? [assets[chainId][v.underlying_asset.toLowerCase()]]
          : assets[chainId]?.[v.vault_currency?.toLowerCase()]
            ? [assets[chainId][v.vault_currency.toLowerCase()]]
            : undefined,
      };
    }));
  }));

  return pools.flat().flatMap(({ value, reason }) => {
    if (reason) console.error(`harmonix-finance: skipping vault: ${reason}`);
    return value ?? [];
  });
};

module.exports = {
  protocolId: '4856',
  timetravel: false,
  apy: getApy,
  url: 'https://app.harmonix.fi/vaults/', // Link to page with pools
};
