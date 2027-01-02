const sdk = require('@defillama/sdk');
const utils = require('../utils');
const { default: axios } = require('axios');

const wrappers = [
  {
    address: '0x9fb76f7ce5fceaa2c42887ff441d46095e494206',
    symbol: 'wstkscUSD',
    underlyingToken: '0xd3DCe716f3eF535C5Ff8d041c1A41C3bd89b97aE',
    stakingVault: '0x4D85bA8c3918359c78Ed09581E5bc7578ba932ba',
    markets: [
      '0x391b3f70e254d582588b27e97e48d1cfcdf0be7e', // Mithras
      '0xb38d431e932fea77d1df0ae0dfe4400c97e597b8', // Euler
      '0x5863a7b7e087e6576de1b6acb38c6c72cac20ac4', // Silo
      '0x2f5dc399b1e31f9808d1ef1256917abd2447c74f', // Silo
    ],
  },
  {
    address: '0xDb58c4DB1a0f45DDA3d2F8e44C3300BB6510c866',
    symbol: 'wstkscBTC',
    underlyingToken: '0xBb30e76d9Bb2CC9631F7fC5Eb8e87B5Aff32bFbd',
  },
  {
    address: '0xe8a41c62bb4d5863c6eadc96792cfe90a1f37c47',
    symbol: 'wstkscETH',
    underlyingToken: '0x3bcE5CB273F0F148010BbEa2470e7b5df84C7812',
    stakingVault: '0x455d5f11Fea33A8fa9D3e285930b478B6bF85265',
    markets: [
      '0x0806af1762bdd85b167825ab1a64e31cf9497038', // Euler
    ],
  },
];

// the staking vaults lent their tokens to markets that were drained by bad debt,
// so count only what they hold or can still withdraw
const getBackingRatio = async ({ stakingVault, markets, underlyingToken }) => {
  if (!stakingVault) return 1;
  const [supply, idle, withdrawable] = await Promise.all([
    sdk.api.abi.call({
      target: stakingVault,
      abi: 'erc20:totalSupply',
      chain: 'sonic',
    }),
    sdk.api.abi.call({
      target: underlyingToken,
      params: [stakingVault],
      abi: 'erc20:balanceOf',
      chain: 'sonic',
    }),
    sdk.api.abi.multiCall({
      calls: markets.map((target) => ({ target, params: [stakingVault] })),
      abi: 'function maxWithdraw(address) view returns (uint256)',
      chain: 'sonic',
    }),
  ]);
  const backing = withdrawable.output.reduce(
    (sum, { output }) => sum + Number(output),
    Number(idle.output)
  );
  return Math.min(1, backing / Number(supply.output));
};

const main = async () => {
  const prices = (await utils.getPriceApiData(`/prices/current/${wrappers
        .map((w) => `sonic:${w.underlyingToken}`)
        .join(',')}`)).coins;
  const infos = await Promise.all(
    wrappers.map((w) => utils.getERC4626Info(w.address, 'sonic'))
  );
  const backingRatios = await Promise.all(wrappers.map(getBackingRatio));
  return infos
    .map((info, i) => {
      const price = prices[`sonic:${wrappers[i].underlyingToken}`];
      if (!price) return null;
      return {
        pool: info.pool,
        chain: 'sonic',
        project: 'trevee-earn',
        symbol: wrappers[i].symbol,
        tvlUsd: (info.tvl / 10 ** price.decimals) * price.price * backingRatios[i],
        apyBase: info.apyBase,
        pricePerShare: info.pricePerShare,
        underlyingTokens: [wrappers[i].underlyingToken],
      };
    })
    .filter(Boolean);
};

module.exports = {
  protocolId: '5526',
  timetravel: false,
  apy: main,
  url: 'https://app.rings.money/earn/mint/',
};
