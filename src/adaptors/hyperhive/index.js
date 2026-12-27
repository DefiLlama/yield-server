const sdk = require('@defillama/sdk');
const utils = require('../utils');

const YIELD_INFO = '0x39D57f0F65FB5afA760cD5F17e3C9F2d8787E2cb';

const GET_YIELD_POOLS_ABI =
  'function getYieldPools() view returns ((address market, address asset, uint8 assetDecimals, uint256 totalAssets, uint256 apyBase, uint256 apyReward, string assetSymbol, address[] rewardTokens, string chain, string url)[] result)';

const apy = async () => {
  const api = new sdk.ChainApi({ chain: 'hyperliquid' });

  const markets = await api.call({
    target: YIELD_INFO,
    abi: GET_YIELD_POOLS_ABI,
  });

  if (!markets.length) return [];

  const priceKeys = [
    ...new Set(
      markets.map((market) => `${market.chain}:${market.asset}`.toLowerCase()),
    ),
  ];

  const { coins } = await utils.getPriceApiData(
    `/prices/current/${priceKeys.join(',')}`,
  );

  return markets
    .map((market) => {
      const chain = market.chain.toLowerCase();
      const asset = market.asset.toLowerCase();
      const token = market.market.toLowerCase();

      const coin = coins[`${chain}:${asset}`];

      if (!coin?.price) return null;

      const totalAssets =
        Number(market.totalAssets) / 10 ** Number(market.assetDecimals);

      return {
        pool: `${token}-${chain}`,
        chain: utils.formatChain(chain),
        project: 'hyperhive',
        symbol: utils.formatSymbol(market.assetSymbol),
        tvlUsd: totalAssets * coin.price,
        apyBase: Number(market.apyBase) / 100 || null,
        apyReward: Number(market.apyReward) / 100,
        underlyingTokens: [asset],
        rewardTokens: market.rewardTokens.map((address) =>
          address.toLowerCase(),
        ),
        token,
        url: market.url,
      };
    })
    .filter((pool) => pool !== null);
};

module.exports = {
  protocolId: '9346',
  timetravel: false,
  apy,
  url: 'https://hyperhive.finance/markets',
};
