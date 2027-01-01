
const axios = require('axios');
const utils = require('../utils');
const sdk = require('@defillama/sdk');

const poolAbi = require('./poolAbi.json');
const accountantAbi = require('./accountantAbi.json');

const LHYPE = '0x5748ae796AE46A4F1348a1693de4b50560485562';
const LHYPE_ACCOUNTANT = '0xcE621a3CA6F72706678cFF0572ae8d15e5F001c3';
const UNDERLYING = '0x5555555555555555555555555555555555555555'; // WHYPE on Hyperliquid
const CHAIN = 'hyperliquid';

/* ---------------------------------
   TVL Calculation Section
----------------------------------*/
const calculateTVL = async (chain = CHAIN) => {
  const totalSupplyCall = sdk.api.abi.call({
    target: LHYPE,
    abi: poolAbi.find((m) => m.name === 'totalSupply'),
    chain,
  });

  const decimalsCall = sdk.api.abi.call({
    target: LHYPE,
    abi: poolAbi.find((m) => m.name === 'decimals'),
    chain,
  });

  const priceKey = `${chain}:${UNDERLYING}`;
  const underlyingPriceCall = axios.get(
    utils.getPriceApiUrl(`/prices/current/${priceKey}?searchWidth=24h`)
  );

  const currentRateCall = sdk.api.abi.call({
    target: LHYPE_ACCOUNTANT,
    abi: accountantAbi.find((m) => m.name === 'getRate'),
    chain,
  });

  const [
    totalSupplyResponse,
    decimalsResponse,
    underlyingPriceResponse,
    currentRateResponse,
  ] = await Promise.all([
    totalSupplyCall,
    decimalsCall,
    underlyingPriceCall,
    currentRateCall,
  ]);

  const decimals = Number(decimalsResponse.output);
  const scalingFactor = 10 ** decimals;

  const totalSupply = Number(totalSupplyResponse.output) / scalingFactor;
  const currentRate = Number(currentRateResponse.output);

  const priceObj = underlyingPriceResponse.data?.coins?.[priceKey];
  if (!priceObj || typeof priceObj.price !== 'number') {
    throw new Error(`No price found for ${priceKey}`);
  }
  const underlyingPrice = priceObj.price;
  const tvlUsd = totalSupply * currentRate * underlyingPrice / scalingFactor;

  return {
    tvlUsd,
    underlyingPrice,
    decimals,
    scalingFactor,
    totalSupply,
    currentRate,
  };
};

/* ---------------------------------
   Adapter Export
----------------------------------*/
const apy = async () => {
  const { tvlUsd, currentRate, scalingFactor } = await calculateTVL(CHAIN);
  // The rate only changes every 2 or 3 days, so a 1-day window gives 0 on most
  // days and too much on the others.
  const { apyBase } = await utils.getRateGrowth({
    chain: CHAIN,
    target: LHYPE_ACCOUNTANT,
    abi: accountantAbi.find((m) => m.name === 'getRate'),
  });

  const pool = {
    pool: `${LHYPE}-${CHAIN}`.toLowerCase(),
    project: 'looped-hype',
    chain: utils.formatChain(CHAIN),
    symbol: 'LHYPE',
    tvlUsd,
    apyBase,
    apyBase7d: apyBase,
    ...(Number(currentRate) / scalingFactor > 0 && { pricePerShare: Number(currentRate) / scalingFactor }),
    underlyingTokens: [UNDERLYING],
  };

  return [pool];
};

module.exports = {
  protocolId: '5871',
  apy,
  apyWindowDays: 7,
  timetravel: false,
  url: 'https://app.loopingcollective.org/product/lhype',
};
