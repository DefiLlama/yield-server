const axios = require('axios');
const sdk = require('@defillama/sdk');

const abi = require('./abi.json');
const { getPriceApiData } = require('../utils');

const token = '0x8c1bed5b9a0928467c9b1341da1d7bd5e10b6549';
const DAY = 86400;
const YEAR = 365 * DAY;
// sharesFromUnderlyingBalance(10000) returns an integer share count, and one
// share is about 1 bp of rate. Underlying owed for 1e18 shares is that same
// rate at full precision. Annualise over the two blocks' own timestamps.
const ONE_SHARE = '1000000000000000000';

const apy = async () => {
  const now = Math.floor(Date.now() / 1000);
  const timestamp7dayAgo = now - 7 * DAY;
  const [blockNow, block7dayAgo] = await Promise.all([
    getPriceApiData(`/block/ethereum/${now}`),
    getPriceApiData(`/block/ethereum/${timestamp7dayAgo}`),
  ]);

  const underlyingFromShares = abi.find(
    (m) => m.name === 'underlyingBalanceFromShares'
  );

  const [rateNowRes, rate7dRes] = await Promise.all([
    sdk.api.abi.call({
      target: token,
      abi: underlyingFromShares,
      params: [ONE_SHARE],
      block: blockNow.height,
    }),
    sdk.api.abi.call({
      target: token,
      abi: underlyingFromShares,
      params: [ONE_SHARE],
      block: block7dayAgo.height,
    }),
  ]);

  const rateNow = Number(rateNowRes.output);
  const rate7d = Number(rate7dRes.output);
  const elapsed = blockNow.timestamp - block7dayAgo.timestamp;
  const apyBase7d = ((rateNow - rate7d) / rate7d) * (YEAR / elapsed) * 100;
  const exchangeRateNow = rateNow / 1e18;

  const priceKey = 'ethereum:0x0000000000000000000000000000000000000000';
  const ethPrice = (await getPriceApiData(`/prices/current/${priceKey}`)).coins[priceKey]?.price;

  const tvl =
    (
      await sdk.api.abi.call({
        target: token,
        abi: abi.find((m) => m.name === 'totalUnderlyingSupply'),
      })
    ).output / 1e18;

  return [
    {
      pool: token,
      symbol: 'lsETH',
      chain: 'Ethereum',
      project: 'liquid-collective',
      tvlUsd: tvl * ethPrice,
      apyBase: apyBase7d,
      apyBase7d,
      ...(exchangeRateNow > 0 && { pricePerShare: exchangeRateNow }),
      underlyingTokens: ['0x0000000000000000000000000000000000000000'],
      isIntrinsicSource: true,
    },
  ];
};

module.exports = {
  protocolId: '3391',
  apy,
  url: 'https://liquidcollective.io/',
};
