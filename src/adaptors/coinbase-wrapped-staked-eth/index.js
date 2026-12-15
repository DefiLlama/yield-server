const sdk = require('@defillama/sdk');
const axios = require('axios');
const abi = require('./abi.js');
const { getPriceApiData } = require('../utils');

const token = '0xBe9895146f7AF43049ca1c1AE358B0541Ea49704';
const DAY = 86400;
const YEAR = 365 * DAY;

const getApy = async () => {
  const tvl = (
    await axios.get('https://api.exchange.coinbase.com/wrapped-assets/CBETH')
  ).data.circulating_supply;

  // ExchangeRateUpdated lands about once a day, so a 1-day diff is 0 on a
  // missed push and about double when two updates fall in the window.
  // A 7-day change, annualised over the blocks' own timestamps, covers
  // every push in the span.
  const now = Math.floor(Date.now() / 1000);
  const [blockNow, block7dayAgo] = await Promise.all([
    getPriceApiData(`/block/ethereum/${now}`),
    getPriceApiData(`/block/ethereum/${now - 7 * DAY}`),
  ]);

  const exchangeRateAbi = abi.find((m) => m.name === 'exchangeRate');
  const exchangeRates = await Promise.all([
    sdk.api.abi.call({
      target: token,
      abi: exchangeRateAbi,
      chain: 'ethereum',
      block: blockNow.height,
    }),
    sdk.api.abi.call({
      target: token,
      abi: exchangeRateAbi,
      chain: 'ethereum',
      block: block7dayAgo.height,
    }),
  ]);

  const rateNow = Number(exchangeRates[0].output);
  const rate7d = Number(exchangeRates[1].output);
  const elapsed = blockNow.timestamp - block7dayAgo.timestamp;
  const apyBase7d = ((rateNow - rate7d) / rate7d) * (YEAR / elapsed) * 100;

  const priceKey = 'ethereum:0x0000000000000000000000000000000000000000';
  const ethPrice = (await getPriceApiData(`/prices/current/${priceKey}`)).coins[
    priceKey
  ]?.price;
  const exchangeRate = rateNow / 1e18;

  return [
    {
      pool: token,
      chain: 'ethereum',
      project: 'coinbase-wrapped-staked-eth',
      symbol: 'cbeth',
      tvlUsd: tvl * exchangeRate * ethPrice,
      apyBase: apyBase7d,
      apyBase7d,
      ...(exchangeRate > 0 && { pricePerShare: exchangeRate }),
      underlyingTokens: ['0x0000000000000000000000000000000000000000'],
      isIntrinsicSource: true,
    },
  ];
};

module.exports = {
  protocolId: '3594',
  timetravel: false,
  apy: getApy,
  url: 'https://coinbase.com',
};
