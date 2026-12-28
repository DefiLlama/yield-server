const sdk = require('@defillama/sdk');
const utils = require('../utils');

const VAULTS = {
  ethereum: {
    sierra: '0xbceb5f6877d979ec621ae694da1102cb95691ad3',
    usdc: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  },
  avax: {
    sierra: '0x6e6080e15f8c0010d333d8caeead29292adb78f7',
    usdc: '0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e',
  },
};

const chainPool = async (chain) => {
  const { sierra, usdc } = VAULTS[chain];
  const [{ rate, apyBase }, totalAssets, { pricesByAddress }] =
    await Promise.all([
      utils.getRateGrowth({
        chain,
        target: sierra,
        abi: 'function convertToAssets(uint256) view returns (uint256)',
        params: ['1000000'],
      }),
      sdk.api.abi.call({ chain, target: sierra, abi: 'uint256:totalAssets' }),
      utils.getPrices([usdc], chain),
    ]);

  return {
    pool: `${sierra}-${chain}`,
    chain: utils.formatChain(chain),
    project: 'sierra-protocol',
    symbol: 'SIERRA',
    tvlUsd: (totalAssets.output / 1e6) * pricesByAddress[usdc],
    apyBase,
    pricePerShare: rate / 1e6,
    underlyingTokens: [usdc],
  };
};

const apy = async () =>
  (await Promise.all(Object.keys(VAULTS).map(chainPool))).filter(
    utils.keepFinite
  );

module.exports = {
  protocolId: '7345',
  timetravel: false,
  apy,
  url: 'https://sierra.money',
};
