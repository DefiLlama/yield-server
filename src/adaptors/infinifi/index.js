const utils = require('../utils');
const sdk = require('@defillama/sdk');
const { ethers } = require('ethers');

const siUSDAddress = '0xDBDC1Ef57537E34680B898E1FEBD3D68c7389bCB';
const iUSDAddress = '0x48f9e38f3070AD8945DFEae3FA70987722E3D89c';
const portalHubAddress = '0x13025F34C1ec2A16bF68f3a3c4e986a3E85CED61';

// add new l2 deployments here
const l2SiUSD = {
  base: {
    chainId: 8453,
    siUSD: '0xA7845e48995A974bD1d130F4CA8C61fA47Fb4107',
    iUSD: '0xF007bA6D86A46Ca9170C387Dd316c58d1c457751',
  },
  monad: {
    chainId: 143,
    siUSD: '0x5855e6B9b3cD6960FA3E751A87353c3e40401b9B',
    iUSD: '0x127066E1982940c33fDC882D9c138296AB15F97f',
  },
};

const lockingControllerCallData = {
  address: '0x1d95cC100D6Cd9C7BbDbD7Cb328d99b3D6037fF7',
  exchangeRateAbi: 'function exchangeRate(uint32 epoch) external view returns (uint256)',
  bucketsAbi: 'function buckets(uint32 epoch) external view returns (address,uint256,uint256)', //  shareToken address, totalReceiptTokens uint256, multiplier uint256
}

const poolsFunction = async () => {
  try {
    const pools = [];

    pools.push(...await computeStakedTokenAPY());
    pools.push(...await computeLockedTokensAPY());

    return pools;
  } catch (error) {
    console.error('Error fetching infiniFi data:', error);
    return [];
  }
};

/**
 * Compute the staked iUSD pools using the 7-day growth of Ethereum's siUSD rate.
 */
async function computeStakedTokenAPY() {
  const timestamp = Math.floor(Date.now() / 1000);
  const [blockNow] = await utils.getBlocksByTime([timestamp], 'ethereum');
  // getERC4626Info uses a 1-day window, and the yield reaches the rate unevenly.
  const [ethereumInfo, { apyBase }] = await Promise.all([
    utils.getERC4626Info(siUSDAddress, 'ethereum', timestamp),
    utils.getRateGrowth({
      chain: 'ethereum',
      target: siUSDAddress,
      abi: 'function convertToAssets(uint256 shares) view returns (uint256)',
      params: ['1000000000000000000'],
    }),
  ]);

  const pools = [];
  const ethereumPool = {
    pool: `${siUSDAddress}-ethereum`.toLowerCase(),
    chain: utils.formatChain('ethereum'),
    project: 'infinifi',
    symbol: 'siUSD',
    tvlUsd: parseFloat(ethers.utils.formatUnits(ethereumInfo.tvl, 18)),
    apyBase,
    pricePerShare: ethereumInfo.pricePerShare,
    poolMeta: 'Staked iUSD',
    url: 'https://infinifi.xyz/',
    underlyingTokens: [iUSDAddress],
    isIntrinsicSource: true,
  };

  for (const [chain, config] of Object.entries(l2SiUSD)) {
    const vault = await sdk.api.abi.call({
      target: portalHubAddress,
      abi: 'function getVault(uint256) external view returns (address)',
      params: [config.chainId],
      block: blockNow,
      chain: 'ethereum',
    });

    const mirroredBalance = await sdk.api.abi.call({
      target: siUSDAddress,
      abi: 'erc20:balanceOf',
      params: [vault.output],
      block: blockNow,
      chain: 'ethereum',
    });

    const mirroredSupply = parseFloat(
      ethers.utils.formatUnits(mirroredBalance.output, 18)
    );

    // Subtract the actual Ethereum mirror balance, which may lag remote supply.
    ethereumPool.tvlUsd -= mirroredSupply * ethereumInfo.pricePerShare;

    // add L2 pool
    try {
      pools.push(await computeL2StakedTokenAPY(chain, config, { ...ethereumInfo, apyBase }));
    } catch (error) {
      console.error(`Error computing L2 staked token APY for ${chain}:`, error);
    }
  }

  // Add Ethereum after subtracting the mirrored balances.
  pools.push(ethereumPool);

  return pools;
}

async function computeL2StakedTokenAPY(chain, config, ethereumInfo) {
  const totalSupply = await sdk.api.abi.call({
    target: config.siUSD,
    abi: 'erc20:totalSupply',
    chain,
  });

  const supply = parseFloat(
    ethers.utils.formatUnits(totalSupply.output, 18)
  );

  return {
    pool: `${config.siUSD}-${chain}`.toLowerCase(),
    chain: utils.formatChain(chain),
    project: 'infinifi',
    symbol: 'siUSD',
    tvlUsd: supply * ethereumInfo.pricePerShare,
    apyBase: ethereumInfo.apyBase,
    pricePerShare: ethereumInfo.pricePerShare,
    poolMeta: 'Staked iUSD',
    url: 'https://infinifi.xyz/',
    underlyingTokens: [config.iUSD],
    isIntrinsicSource: false,
  };
}

/**
 * Compute the APY for the locked tokens, this is a bit more complex, we need to get the exchange rate for the bucket and the total supply of the bucket
 * This is done using multicalls to the locking controller contract and querying for blockNow and a block 7 days ago
 * @returns {Promise<{pool: string;chain: any;project: string;symbol: any;tvlUsd: number;apyBase: number;poolMeta: string;url: string;}[]>}
 */
async function computeLockedTokensAPY() {
  const pools = [];
  const dateNow = Math.floor(Date.now() / 1000);
  const date7dAgo = dateNow - 7 * 24 * 60 * 60;
  const [block7dAgo, blockNow] = await utils.getBlocksByTime([date7dAgo, dateNow], 'ethereum');
  const buckets = [1, 2, 4, 6, 8, 13];

  const multicallOptionsNow = {
    abi: lockingControllerCallData.exchangeRateAbi,
    calls: buckets.map((bucket) => ({
      target: lockingControllerCallData.address,
      params: [bucket.toString()],
    })),
    block: blockNow,
    chain: 'ethereum',
  };


  const multicallOptionsTotalSupplyNow = {
    abi: lockingControllerCallData.bucketsAbi,
    calls: buckets.map((bucket) => ({
      target: lockingControllerCallData.address,
      params: [bucket.toString()],
    })),
    block: blockNow,
    chain: 'ethereum',
  };

  const multicallOptions7dAgo = {
    abi: lockingControllerCallData.exchangeRateAbi,
    calls: buckets.map((bucket) => ({
      target: lockingControllerCallData.address,
      params: [bucket.toString()],
    })),
    block: block7dAgo,
    chain: 'ethereum',
  };

  const multicallNow = await sdk.api.abi.multiCall(multicallOptionsNow);
  const multicallBucketsNow = await sdk.api.abi.multiCall(multicallOptionsTotalSupplyNow);
  const multicall7dAgo = await sdk.api.abi.multiCall(multicallOptions7dAgo);

  for (let i = 0; i < buckets.length; i++) {
    const bucket = buckets[i];
    const exchangeRateNow = multicallNow.output[i];
    const bucketData = multicallBucketsNow.output[i];
    const tokenAddress = bucketData.output[0];
    const totalSupplyNow = bucketData.output[1];
    const totalSupplyNowNormalized = parseFloat(ethers.utils.formatUnits(totalSupplyNow, 18));
    const exchangeRate7dAgo = multicall7dAgo.output[i];
    const exchangeRateNowNormalized = parseFloat(ethers.utils.formatUnits(exchangeRateNow.output, 18));
    const exchangeRate7dAgoNormalized = parseFloat(ethers.utils.formatUnits(exchangeRate7dAgo.output, 18));
    const apy = (exchangeRateNowNormalized / exchangeRate7dAgoNormalized) ** (365 / 7) * 100 - 100;

    pools.push({
      pool: `${tokenAddress}-ethereum`.toLowerCase(),
      chain: utils.formatChain('ethereum'),
      project: 'infinifi',
      symbol: `liUSD-${bucket}w`,
      tvlUsd: totalSupplyNowNormalized,
      apyBase: apy,
      pricePerShare: exchangeRateNowNormalized,
      poolMeta: `Locked iUSD - ${bucket} week${bucket > 1 ? 's' : ''}`,
      url: 'https://infinifi.xyz/',
      underlyingTokens: [iUSDAddress],
    });
  }

  return pools;
}

module.exports = {
  protocolId: '6245',
  timetravel: true,
  apy: poolsFunction,
  apyWindowDays: 7,
  url: 'https://infinifi.xyz/',
};
