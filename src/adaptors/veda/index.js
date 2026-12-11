const sdk = require('@defillama/sdk');
const axios = require('axios');
const utils = require('../utils');
const { addMerklRewardApy } = require('../merkl/merkl-additional-reward');

const vaults = [
  {
    name: 'Lido Golden Goose Vault',
    symbol: 'GGV',
    vault: '0xef417FCE1883c6653E7dC6AF7c6F85CCDE84Aa09',
    chain: 'ethereum',
    decimals: 18,
    underlyingTokens: [
      '0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84', // stETH
      '0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0', // wstETH
    ],
    url: 'https://app.veda.tech/vaults/lido-golden-goose-vault',
  },
  {
    name: 'Lombard DeFi Vault',
    symbol: 'LBTCv',
    vault: '0x5401b8620E5FB570064CA9114fd1e135fd77D57c',
    chain: 'ethereum',
    decimals: 8,
    apiUrl:
      'https://bff.prod.lombard-fi.com/sevenseas-api/daily-data/all/0x5401b8620E5FB570064CA9114fd1e135fd77D57c/0/latest',
    underlyingTokens: [
      '0x8236a87084f8B84306f72007F36F2618A5634494', // LBTC
      '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', // WBTC
    ],
    url: 'https://app.veda.tech/vaults/lombard-defi-vault',
  },
  {
    name: 'PlasmaUSD',
    symbol: 'PlasmaUSD',
    vault: '0xd1074E0AE85610dDBA0147e29eBe0D8E5873a000',
    chain: 'ethereum',
    displayChain: 'plasma',
    chains: ['ethereum', 'plasma'],
    decimals: 6,
    underlyingTokens: [
      'ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', // USDC
      'ethereum:0xdac17f958d2ee523a2206206994597c13d831ec7', // USDT
      'ethereum:0x6b175474e89094c44da98b954eedeac495271d0f', // DAI
    ],
    url: 'https://app.veda.tech/vaults/plasmausd',
  },
  {
    name: 'Veda USD Vault',
    symbol: 'vedaUSD',
    vault: '0x71b9601d96B7e43C434d07D4AE1Aa26650920aA7',
    chain: 'ethereum',
    decimals: 6,
    underlyingTokens: [
      '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', // USDC
    ],
    url: 'https://app.veda.tech/vaults/usd-vault',
  },
  ...[
    [
      'Balanced Yield USDC',
      'balancedUSDC',
      '0xcaae49fb7f74cCFBE8A05E6104b01c097a78789f',
    ],
    [
      'Boosted Yield USDC',
      'boostedUSDC',
      '0xDbD87325D7b1189Dcc9255c4926076fF4a96A271',
    ],
    [
      'Advanced Strategies USDC',
      'sentoraUSDC',
      '0x9761DDF8e79930b334f1Be1BD93aBE3695061CcA',
    ],
  ].map(([name, symbol, vault]) => ({
    name,
    symbol,
    vault,
    chain: 'ink',
    decimals: 6,
    underlyingTokens: ['0x2D270e6886d130D724215A266106e6832161EAEd'],
    poolMeta: `Kraken DeFi Earn ${name}`,
    url: 'https://www.kraken.com/defi-earn',
  })),
  {
    name: 'Advanced Strategies BTC',
    symbol: 'sentoraBTC',
    vault: '0x7Dee0120739b7ec048B469939EFB178ADbbB19B2',
    chain: 'ink',
    decimals: 8,
    underlyingTokens: ['0x73E0C0d45E048D25Fc26Fa3159b0aA04BfA4Db98'],
    poolMeta: 'Kraken DeFi Earn Advanced Strategies BTC',
    url: 'https://www.kraken.com/defi-earn',
  },
  {
    name: 'Kinetiq Earn Vault',
    symbol: 'vkHYPE',
    vault: '0x9BA2EDc44E0A4632EB4723E81d4142353e1bB160',
    chain: 'hyperliquid',
    decimals: 18,
    underlyingTokens: [
      '0x5555555555555555555555555555555555555555', // WHYPE
      '0xfD739d4e423301CE9385c1fb8850539D657C296D', // kHYPE
    ],
    poolMeta: 'Kinetiq Earn',
    url: 'https://kinetiq.xyz/earn',
  },
  {
    name: 'mUSD Vault',
    symbol: 'vmUSD',
    vault: '0x1C8a336051D2024E318A229d01F9F6CF96efD316',
    chain: 'monad',
    decimals: 6,
    underlyingTokens: ['0xacA92E438df0B2401fF60dA7E4337B687a2435DA'], // mUSD
    poolMeta: 'MetaMask Money Account',
    url: 'https://metamask.io/money',
  },
];

const SECONDS_PER_DAY = 86400;

const calculateApr = (currentRate, pastRate, days) => {
  if (!pastRate || pastRate <= 0 || currentRate === pastRate) return null;
  return ((currentRate - pastRate) / pastRate / days) * 365 * 100;
};

const getBlock = async (timestamp, chain = 'ethereum') => {
  try {
    return (await utils.getPriceApiData(`/block/${chain}/${timestamp}`)).height;
  } catch (e) {
    console.error(`Error fetching block for ${chain} at ${timestamp}:`, e.message);
    return null;
  }
};

const getAccountant = async (vaultAddress, chain) => {
  try {
    const hookResult = await sdk.api.abi.call({
      target: vaultAddress,
      abi: 'function hook() view returns (address)',
      chain,
    });

    if (hookResult.output === '0x0000000000000000000000000000000000000000') {
      return null;
    }

    const accountantResult = await sdk.api.abi.call({
      target: hookResult.output,
      abi: 'function accountant() view returns (address)',
      chain,
    });
    return accountantResult.output;
  } catch (e) {
    return null;
  }
};

const getRate = async (accountant, chain, block) => {
  try {
    const result = await sdk.api.abi.call({
      target: accountant,
      abi: 'function getRate() view returns (uint256)',
      chain,
      block: block || undefined,
    });
    return Number(result.output);
  } catch (e) {
    return null;
  }
};

const getTotalSupply = async (vault) => {
  if (vault.chains) {
    const supplies = await Promise.all(
      vault.chains.map(async (chain) => {
        try {
          const result = await sdk.api.abi.call({
            target: vault.vault,
            abi: 'erc20:totalSupply',
            chain,
          });
          return Number(result.output) / Math.pow(10, vault.decimals);
        } catch (e) {
          return 0;
        }
      })
    );
    return supplies.reduce((sum, s) => sum + s, 0);
  }

  const result = await sdk.api.abi.call({
    target: vault.vault,
    abi: 'erc20:totalSupply',
    chain: vault.chain,
  });
  return Number(result.output) / Math.pow(10, vault.decimals);
};

const getTvl = async (vault, totalSupply, currentRate) => {
  const vaultKey = `${vault.chain}:${vault.vault}`;
  const token0 = vault.underlyingTokens[0];
  const underlyingKey = token0.includes(':') ? token0 : `${vault.chain}:${token0}`;
  const priceRes = await axios.get(
    utils.getPriceApiUrl(`/prices/current/${vaultKey},${underlyingKey}`)
  );

  if (priceRes.data.coins[vaultKey]?.price) {
    return totalSupply * priceRes.data.coins[vaultKey].price;
  }
  if (priceRes.data.coins[underlyingKey]?.price) {
    const rate = currentRate / Math.pow(10, vault.decimals);
    return totalSupply * rate * priceRes.data.coins[underlyingKey].price;
  }
  return 0;
};

const getApyFromApi = async (apiUrl) => {
  try {
    const response = await axios.get(apiUrl);
    const data = response.data;
    if (!data || data.length === 0) return null;

    if (data.length < 7) return null;
    // The share price only steps every 1-4 days, so a single daily_apy is 0 on
    // flat days and a multiple of the real APR on step days.
    return data.slice(0, 7).reduce((sum, d) => sum + (d.daily_apy || 0), 0) / 7;
  } catch (e) {
    return null;
  }
};

const apy = async () => {
  const now = Math.floor(Date.now() / 1000);
  const block7dByChain = {};
  const getBlock7d = (chain) =>
    (block7dByChain[chain] ??= getBlock(now - 7 * SECONDS_PER_DAY, chain));

  const pools = [];

  for (const vault of vaults) {
    try {
      const accountant = await getAccountant(vault.vault, vault.chain);
      if (!accountant) continue;

      const currentRate = await getRate(accountant, vault.chain, null);
      if (!currentRate) continue;

      const totalSupply = await getTotalSupply(vault);
      const tvlUsd = await getTvl(vault, totalSupply, currentRate);

      let apyBase;
      if (vault.apiUrl) {
        apyBase = (await getApyFromApi(vault.apiUrl)) || 0;
      } else {
        const block7d = await getBlock7d(vault.chain);
        const rate7d = block7d
          ? await getRate(accountant, vault.chain, block7d)
          : null;
        apyBase = calculateApr(currentRate, rate7d, 7) || 0;
      }

      const poolChain = vault.displayChain || vault.chain;
      pools.push({
        pool: `${vault.vault}-${poolChain}`.toLowerCase(),
        chain: utils.formatChain(poolChain),
        project: 'veda',
        symbol: vault.symbol,
        tvlUsd,
        apyBase,
        apyBase7d: apyBase,
        underlyingTokens: vault.underlyingTokens,
        poolMeta: vault.poolMeta,
        url: vault.url,
      });
    } catch (e) {
      console.error(`Error processing ${vault.name}:`, e.message);
    }
  }

  return addMerklRewardApy(pools, 'veda', (p) => p.pool.split('-')[0]);
};

module.exports = {
  protocolId: '5825',
  timetravel: false,
  apyWindowDays: 7,
  apy,
  url: 'https://veda.tech/',
};
