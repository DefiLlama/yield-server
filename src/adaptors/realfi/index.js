const sdk = require('@defillama/sdk');
const utils = require('../utils');

const CHAIN = 'ethereum';
const SUSDRF = '0x8f4507d315acf966fe21f9f4fee4f7e1a6d4c400';
const USDRF = '0xd75647217206052f6090678905026aa374431563';

const apy = async () => {
  const [{ rate, apyBase }, totalAssets, { pricesByAddress }] =
    await Promise.all([
      utils.getRateGrowth({
        chain: CHAIN,
        target: SUSDRF,
        abi: 'function convertToAssets(uint256) view returns (uint256)',
        params: ['1000000'],
      }),
      sdk.api.abi.call({
        chain: CHAIN,
        target: SUSDRF,
        abi: 'uint256:totalAssets',
      }),
      utils.getPrices([USDRF], CHAIN),
    ]);

  return [
    {
      pool: `${SUSDRF}-${CHAIN}`,
      chain: utils.formatChain(CHAIN),
      project: 'realfi',
      symbol: 'sUSDrf',
      tvlUsd: (totalAssets.output / 1e6) * pricesByAddress[USDRF],
      apyBase,
      pricePerShare: rate / 1e6,
      underlyingTokens: [USDRF],
    },
  ].filter(utils.keepFinite);
};

module.exports = {
  protocolId: '8875',
  timetravel: false,
  apy,
  url: 'https://app.realfi.co',
};
