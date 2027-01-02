const axios = require('axios');
const sdk = require('@defillama/sdk');
const utils = require('../utils');

const SAVAX_ADDRESS = '0x2b2C81e08f1Af8835a78Bb2A90AE924ACE0eA4bE';
const AVAX_ADDRESS = '0xb31f66aa3c1e785363f0875a1b74e27b85fd66c7';

const abi = {
  totalPooledAvax: {
    inputs: [],
    name: 'totalPooledAvax',
    outputs: [{ internalType: 'uint256', name: '', type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
  getPooledAvaxByShares: {
    inputs: [{ internalType: 'uint256', name: 'shareAmount', type: 'uint256' }],
    name: 'getPooledAvaxByShares',
    outputs: [{ internalType: 'uint256', name: '', type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
};

const ONE_E18 = '1000000000000000000';

const main = async () => {
  // Rewards reach the rate unevenly, so a 1-day window gives a much too high
  // yearly rate after a day with more of them.
  const [totalPooledAvax, { rate, apyBase }] = await Promise.all([
    sdk.api.abi.call({
      target: SAVAX_ADDRESS,
      chain: 'avax',
      abi: abi.totalPooledAvax,
    }),
    utils.getRateGrowth({
      chain: 'avax',
      target: SAVAX_ADDRESS,
      abi: abi.getPooledAvaxByShares,
      params: [ONE_E18],
    }),
  ]);

  const priceKey = `avax:${AVAX_ADDRESS}`;
  const avaxPrice = (await utils.getPriceApiData(`/prices/current/${priceKey}`)).coins[priceKey]?.price;

  const tvlUsd = (totalPooledAvax.output / 1e18) * avaxPrice;

  return [
    {
      pool: SAVAX_ADDRESS,
      chain: utils.formatChain('avalanche'),
      project: 'benqi-staked-avax',
      symbol: 'sAVAX',
      tvlUsd,
      apyBase,
      apyBase7d: apyBase,
      pricePerShare: rate / 1e18,
      underlyingTokens: [AVAX_ADDRESS],
      poolMeta: 'Unstaking Cooldown: 15days',
      isIntrinsicSource: true,
    },
  ];
};

module.exports = {
  protocolId: '1427',
  timetravel: false,
  apy: main,
  apyWindowDays: 7,
  url: 'https://staking.benqi.fi/stake',
};
