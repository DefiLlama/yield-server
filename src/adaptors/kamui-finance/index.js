const sdk = require('@defillama/sdk');
const utils = require('../utils');

const CHAIN = 'ethereum';
const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const VAULTS = {
  USDst: '0xcda323c2df692d989b24ba51d0acca924cf9a344',
  USDbl: '0xa5ae405242f42c47996a0c6857ff10a77f9bdee6',
  USDbt: '0x9e0db8f43bb91e2148b0db920e21370525cf3aab',
};
const ONE_SHARE = (10n ** 18n).toString();

const vaultPool = async ([symbol, vault], usdcPrice) => {
  const [{ rate, apyBase }, totalAssets] = await Promise.all([
    utils.getRateGrowth({
      chain: CHAIN,
      target: vault,
      abi: 'function convertToAssets(uint256) view returns (uint256)',
      params: [ONE_SHARE],
    }),
    sdk.api.abi.call({
      chain: CHAIN,
      target: vault,
      abi: 'uint256:totalAssets',
    }),
  ]);

  return {
    pool: `${vault}-${CHAIN}`,
    chain: utils.formatChain(CHAIN),
    project: 'kamui-finance',
    symbol,
    tvlUsd: (totalAssets.output / 1e6) * usdcPrice,
    apyBase,
    pricePerShare: rate / 1e6,
    underlyingTokens: [USDC],
  };
};

const apy = async () => {
  const { pricesByAddress } = await utils.getPrices([USDC], CHAIN);
  const pools = await Promise.all(
    Object.entries(VAULTS).map((v) => vaultPool(v, pricesByAddress[USDC]))
  );
  return pools.filter(utils.keepFinite);
};

module.exports = {
  protocolId: '8639',
  timetravel: false,
  apy,
  url: 'https://kamui.finance',
};
