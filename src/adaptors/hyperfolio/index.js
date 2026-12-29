const { api } = require('@defillama/sdk');
const utils = require('../utils');

const YIELD_IFNO = '0xDB31423230b8d813c45213566C93eB926B46E09D';

async function apy() {
  const chain = 'hyperliquid';
  const pools = (
    await api.abi.call({
      target: YIELD_IFNO,
      abi: abi.getInfo,
      chain,
    })
  ).output;

  const coinsKey = pools.map((pool) => `${chain}:${pool.asset}`);
  const { coins } = await utils.getPriceApiData(`/prices/current/${coinsKey}`);

  const farmToTvls = {};
  const farmAddresses = {};
  pools
    .map((item) => item.farmAddress)
    .forEach((item) => {
      farmAddresses[item] = {};
    });

  for (const item of Object.keys(farmAddresses)) {
    const result = (
      await api.abi.call({
        target: item,
        abi: abi.getTvl,
        chain,
      })
    ).output;
    farmToTvls[item.toLowerCase()] = result;
  }

  const d = pools
    .map((pool) => {
      const tvlRows = farmToTvls[pool.farmAddress.toLowerCase()] ?? [];
      const tvlInfo = tvlRows.find((item) => item.pid === pool.pid);
      const price = coins?.[`${chain}:${pool.asset}`]?.price;
      if (!tvlInfo || !price) return null;

      const tvl = tvlInfo.tvl / 10 ** pool.assetDecimals;

      const tvlPrice = tvl * price;
      const apy = pool.apy / 10 ** 16;
      return {
        chain,
        pool: `${pool.farmAddress}-${pool.pid}`.toLowerCase(),
        symbol: pool.assetSymbol,
        underlyingTokens: [pool.asset],
        tvlUsd: tvlPrice,
        apyBase: apy,
        url: `https://hyperfolio.io/account`,
        project: 'hyperfolio',
      };
    })
    .filter((pool) => pool !== null);
  return d;
}

const abi = {
  getTvl:
    'function getPoolTotalTvl() view returns (tuple(uint256 pid, address assets, uint256 tvl)[])',
  getInfo:
    'function getAllPoolInfo() view returns (tuple(uint256 pid, address farmAddress, address asset, string assetSymbol, uint256 assetDecimals, address reward, uint256 apy, uint256 price)[])',
};

module.exports = {
  protocolId: '8819',
  apy: apy,
};
