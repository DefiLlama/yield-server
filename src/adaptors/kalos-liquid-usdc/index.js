const utils = require('../utils');

// kylUSDC: an ERC-4626 vault. It keeps a USDC reserve for exits and supplies the rest to HyperLend's Elysium market.
const KYLUSDC = '0x5204eF185E92A00a4f070B3EfEcb2aB6d99b7234';
const USDC = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65';
const CHAIN = 'elysium';

const apy = async () => {
  const [vault, prices] = await Promise.all([
    utils.getERC4626Info(KYLUSDC, CHAIN, undefined, {
      assetUnit: '1000000000000000000000000', // 1M kylUSDC (18 decimals): USDC has only 6
    }),
    utils.getPrices([USDC], CHAIN),
  ]);

  return [
    {
      pool: `${KYLUSDC}-${CHAIN}`.toLowerCase(),
      chain: utils.formatChain(CHAIN),
      project: 'kalos-liquid-usdc',
      symbol: 'USDC',
      tvlUsd: (vault.tvl / 1e6) * prices.pricesByAddress[USDC.toLowerCase()],
      apyBase: vault.apyBase,
      // The helper falls back to 18 asset decimals if it can't read them (USDC has 6): leave the 1e12 too small price out.
      ...(vault.pricePerShare > 0.01 && { pricePerShare: vault.pricePerShare }),
      underlyingTokens: [USDC],
      poolMeta: 'kylUSDC',
      token: KYLUSDC,
    },
  ];
};

module.exports = {
  protocolId: '9751',
  timetravel: false,
  apy,
  url: `https://www.kalos.fun/swap?inputCurrency=${USDC}&outputCurrency=${KYLUSDC}`,
};
