const axios = require('axios');
const sdk = require('@defillama/sdk');
const utils = require('../utils');

const CHAIN = 'ethereum';
const PROVENANCE_API = 'https://api.provenance.io';
const WINDOW_DAYS = 7;

// These vaults live on Provenance and their shares are bridged to Ethereum, where holders have them.
const PROVENANCE_VAULTS = [
  {
    symbol: 'nvHOME',
    token: '0xdc1c0534109e2db74fe800c84096547541607859',
    shareDenom: 'nuva.home',
  },
  {
    symbol: 'nvYLDS',
    token: '0x5965f8e28ec14b58e49569f382a50f4f0b238327',
    shareDenom: 'nuva.ylds',
  },
];

// Shares have 12 decimals and the vault values are in YLDS with 6.
const SHARE_DECIMALS = 12;
const YLDS_DECIMALS = 6;
const YLDS_PRICE_KEY = 'provenance:uylds.fcc';

// nvPRIME is an Ethereum vault that holds Hastra PRIME one to one, so it earns PRIME's rate.
const NVPRIME = '0xc360e625f19a7ea47e47810b13e386221d5187d1';
const PRIME = '0x19ebb35279a16207ec4ba82799cc64715065f7f6';
const WYLDS = '0x6ad038ca6c04e885630851278ca0a856ad9a66cc';

const provenance = async (path, height) => {
  const { data } = await axios.get(`${PROVENANCE_API}${path}`, {
    headers: height ? { 'x-cosmos-block-height': String(height) } : {},
  });
  return data;
};

const blockAt = async (height) => {
  const { block } = await provenance(
    `/cosmos/base/tendermint/v1beta1/blocks/${height}`
  );
  return {
    height: Number(block.header.height),
    time: Date.parse(block.header.time) / 1000,
  };
};

// A block close to `WINDOW_DAYS` ago, found from the average block time. Its real time is
// returned, so the yield uses the exact window.
const windowBlocks = async () => {
  const now = await blockAt('latest');
  const sample = await blockAt(now.height - 100000);
  const secondsPerBlock = (now.time - sample.time) / 100000;
  const then = await blockAt(
    now.height - Math.round((WINDOW_DAYS * 86400) / secondsPerBlock)
  );
  return { now, then };
};

const shareValueAt = async (shareDenom, height) => {
  const { vault, total_vault_value: value } = await provenance(
    `/vault/v1/vaults/${shareDenom}`,
    height
  );
  return (
    Number(value.amount) /
    10 ** YLDS_DECIMALS /
    (Number(vault.total_shares.amount) / 10 ** SHARE_DECIMALS)
  );
};

const provenancePools = async () => {
  const [{ now, then }, prices] = await Promise.all([
    windowBlocks(),
    utils.getPriceApiCoins([YLDS_PRICE_KEY]),
  ]);
  const days = (now.time - then.time) / 86400;

  return Promise.all(
    PROVENANCE_VAULTS.map(async ({ symbol, token, shareDenom }) => {
      const [valueNow, valueThen, supply] = await Promise.all([
        shareValueAt(shareDenom),
        shareValueAt(shareDenom, then.height),
        sdk.api.erc20.totalSupply({ chain: CHAIN, target: token }),
      ]);
      return {
        pool: `${token}-${CHAIN}`,
        chain: utils.formatChain(CHAIN),
        project: 'nuva',
        symbol,
        tvlUsd:
          (supply.output / 10 ** SHARE_DECIMALS) *
          valueNow *
          prices[YLDS_PRICE_KEY]?.price,
        apyBase: ((valueNow / valueThen) ** (365 / days) - 1) * 100,
        pricePerShare: valueNow,
      };
    })
  );
};

const primePool = async () => {
  const [{ rate, apyBase }, primeHeld, { pricesByAddress }] = await Promise.all(
    [
      utils.getRateGrowth({
        chain: CHAIN,
        target: PRIME,
        abi: 'function convertToAssets(uint256) view returns (uint256)',
        params: ['1000000'],
        days: WINDOW_DAYS,
      }),
      sdk.api.abi.call({
        chain: CHAIN,
        target: NVPRIME,
        abi: 'uint256:totalAssets',
      }),
      utils.getPrices([WYLDS], CHAIN),
    ]
  );

  return {
    pool: `${NVPRIME}-${CHAIN}`,
    chain: utils.formatChain(CHAIN),
    project: 'nuva',
    symbol: 'nvPRIME',
    tvlUsd: (primeHeld.output / 1e6) * (rate / 1e6) * pricesByAddress[WYLDS],
    apyBase,
    underlyingTokens: [PRIME],
  };
};

const apy = async () => {
  const [bridged, prime] = await Promise.all([provenancePools(), primePool()]);
  return [...bridged, prime].filter(utils.keepFinite);
};

module.exports = {
  protocolId: '8148',
  timetravel: false,
  apy,
  url: 'https://nuva.finance',
};
