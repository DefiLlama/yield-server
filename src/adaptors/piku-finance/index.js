const sdk = require('@defillama/sdk');
const utils = require('../utils');

// Piku's other tokens are left out on purpose. aFXArbUSDTRY has a pool in the accountable
// adapter. CarryTradeUSDTRYLeverage is an unhedged lira position, so its price change is a
// return and not a yield, and USP holds part of its reserve in it.
const CHAIN = 'ethereum';
const TOKEN = '0x827ce7e8e35861d9ac7fe002755767b695a5594a';
const FEED = '0x1c7bEc0281080C0A4f85e55151191aF27EC69940';
const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';

// Wallets that back USP. The shares they hold are Piku's own reserve.
const USP_RESERVES = [
  '0xb7f15d1122c0F91eE77C1172B9EFa4C061952E3C',
  '0x16c4150e22c53eCE02bB70763625DD3d61f1E7E9',
  '0xa056f4a4213e78890ea6cdae7567ce9287c97726',
  '0x32a605e91ecc3ab972697e58712f6c9c37cabc1d',
  '0xe08b04Aa20F16fD0d5c38A98731d2d812bf8a36F',
];

const apy = async () => {
  const [{ rate, apyBase }, supply, reserves] = await Promise.all([
    // The price moves in uneven steps, so it is measured over 30 days.
    utils.getRateGrowth({
      chain: CHAIN,
      target: FEED,
      abi: 'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
      pick: (output) => output.answer,
      days: 30,
    }),
    sdk.api.erc20.totalSupply({ chain: CHAIN, target: TOKEN }),
    sdk.api.abi.multiCall({
      chain: CHAIN,
      abi: 'erc20:balanceOf',
      calls: USP_RESERVES.map((wallet) => ({
        target: TOKEN,
        params: [wallet],
      })),
    }),
  ]);
  const pricePerShare = rate / 1e8;
  const heldByUsp = reserves.output.reduce(
    (sum, { output }) => sum + Number(output),
    0
  );

  return [
    {
      pool: `${TOKEN}-${CHAIN}`,
      chain: utils.formatChain(CHAIN),
      project: 'piku-finance',
      symbol: 'StockMarketTRBasisTrade',
      tvlUsd: ((supply.output - heldByUsp) / 1e18) * pricePerShare,
      apyBase,
      pricePerShare,
      underlyingTokens: [USDC],
    },
  ].filter(utils.keepFinite);
};

module.exports = {
  protocolId: '7012',
  timetravel: false,
  apy,
  url: 'https://piku.co',
};
