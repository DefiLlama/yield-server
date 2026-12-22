const sdk = require('@defillama/sdk');
const { getERC4626Info, getPrices } = require('../utils');

// sUSD8: a Morpho Vault V2 (ERC-4626) whose asset is USD8. USD8 protocol
// revenue is paid into the vault and streamed into the share price, so the
// APY is the 24h change of convertToAssets (no fees, no reward tokens).
const SUSD8 = '0x79B1c5b1e024a4346D3c2F297E213118D26972f7';
const USD8 = '0x2fE01f5E235eeaB9045066f873f531dE20f31947';
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
// USD8 is minted 1:1 against USDC and redeemed from the Treasury's USDC
// reserve; usd8ToUsdcRate() = min(reserve, supply) / supply (WAD).
const TREASURY = '0x0EaE2d44dfeb2154F60CD702Dc2C9c5aBb090F05';

const apy = async (timestamp) => {
  const [info, rate, { pricesByAddress }] = await Promise.all([
    getERC4626Info(SUSD8, 'ethereum', timestamp),
    sdk.api.abi.call({
      target: TREASURY,
      abi: 'uint256:usd8ToUsdcRate',
      chain: 'ethereum',
    }),
    getPrices([`ethereum:${USDC}`]),
  ]);
  const usdcPrice = pricesByAddress[USDC.toLowerCase()];
  if (usdcPrice === undefined) return [];
  const usd8Price = (Number(rate.output) / 1e18) * usdcPrice;

  return [
    {
      pool: `${SUSD8}-ethereum`.toLowerCase(),
      chain: 'Ethereum',
      project: 'usd8',
      symbol: 'USD8',
      tvlUsd: (Number(info.tvl) / 1e18) * usd8Price,
      apyBase: info.apyBase,
      pricePerShare: info.pricePerShare,
      underlyingTokens: [USD8],
      token: SUSD8,
      poolMeta: 'sUSD8',
      url: 'https://usd8.fi',
    },
  ];
};

module.exports = {
  protocolId: '9177',
  timetravel: false,
  apy,
  url: 'https://usd8.fi',
};
