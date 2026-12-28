const utils = require('../utils');

const API_URL =
  'https://boost.btcfi.one/api/platform/info/products/5534c4c2-9cb4-4514-99f5-4c79a7030b27';
const PROJECT_NAME = 'btcfi-cdp';

const toNumber = (value, field) => {
  // parseFloat rejects null and '', which Number would turn into 0
  if (!Number.isFinite(parseFloat(value)) || !Number.isFinite(Number(value)))
    throw new Error(`btcfi-cdp: invalid ${field}: ${value}`);
  return Number(value);
};

const apy = async () => {
  const data = await utils.getData(API_URL);

  const cbBTCPool = {
    pool: `0x4F7aB59b5AC112970F5dD66D8a7ac505c8E5e08B-base`.toLowerCase(),
    chain: utils.formatChain('base'),
    project: PROJECT_NAME,
    symbol: 'cbBTC', // cbBTC
    tvlUsd: toNumber(data?.lifecycle?.currentTVL, 'currentTVL'),
    apyBase: toNumber(data?.yieldModel?.baseAPY, 'baseAPY') * 100, // fraction
    underlyingTokens: ['0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf'], // cbBTC address
    url: 'https://boost.btcfi.one/dashboard',
  };

  return [cbBTCPool];
};

module.exports = {
  protocolId: '4501',
  apy: apy,
};
