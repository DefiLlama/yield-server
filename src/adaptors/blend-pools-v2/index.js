const {
  PoolV2,
  BackstopToken,
  Backstop,
  FixedMath,
} = require('@blend-capital/blend-sdk');
const { keepFinite, formatChain, getData, getPriceApiData } = require('../utils');

// https://github.com/blend-capital/docs-v2/blob/main/mainnet-deployments.md
const BACKSTOPS = [
  'CAQQR5SWBXKIGZKPBZDH3KM5GQ5GUTPKB7JAFCINLZBC5WXPJKRG3IM7', // V2
  'CCS4AZ5ORM6VLLPJTJUFRNXWBMHOO3L5WHHRPL2ZMILE35ZDMQFHOQMJ', // V2.1
];
const BLND_ID = 'CD25MNVTZDL4Y3XBCPCJXGXATV5WUHHOWMYFF4YBEGU5FCPGMYTVG5JY';
// Pools might rotate out of rewards zones so automatic discovery in getPoolIds could show a pool on one day but not the
// next. Pools in this array are always tracked.
const BLEND_POOLS = [
  'CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD', // Fixed (V2)
  'CCCCIQSDILITHMM7PBSLVDT5MISSY7R26MNZXCX4H7J5JQ5FPIYOGYFS', // YieldBlox (V2)
  'CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO', // Fixed v2.1 (V2.1)
];
const NETWORK = {
  rpc: 'https://soroban-rpc.creit.tech/',
  passphrase: 'Public Global Stellar Network ; September 2015',
};

const getPoolIds = async () => {
  const poolIds = new Set(BLEND_POOLS);
  for (const backstopId of BACKSTOPS) {
    try {
      const backstop = await Backstop.load(NETWORK, backstopId);
      backstop.config.rewardZone.forEach((poolId) => poolIds.add(poolId));
    } catch (e) {
      console.error(
        `blend-pools-v2: backstop ${backstopId} reward zone skipped: ${e.message}`
      );
    }
  }
  return poolIds;
};

const getApy = async (poolId, blndPrice) => {
  const pool = await PoolV2.load(NETWORK, poolId);
  // Skip pools that have been admin frozen - Pool is very likely to be broken
  if (pool.metadata.status === 4) return [];

  const coinIds = pool.metadata.reserveList.map((asset) => `stellar:${asset}`);
  const { coins } = await getPriceApiData(
    `/prices/current/${coinIds.join(',').toLowerCase()}`
  );
  let pools = [];

  for (const reserve of Array.from(pool.reserves.values())) {
    const coin = coins[`stellar:${reserve.assetId}`.toLowerCase()];
    const price = coin?.price;

    if (price) {
      let supplyEmissionsAPR = undefined;
      let borrowEmissionsAPR = undefined;
      if (reserve.supplyEmissions) {
        const supplyEmissionsPerAsset =
          reserve.supplyEmissions.emissionsPerYearPerToken(
            reserve.totalSupply(),
            reserve.config.decimals
          );

        supplyEmissionsAPR = (supplyEmissionsPerAsset * blndPrice) / price;
      }
      if (reserve.borrowEmissions) {
        const borrowEmissionsPerAsset =
          reserve.borrowEmissions.emissionsPerYearPerToken(
            reserve.totalLiabilities(),
            reserve.config.decimals
          );
        borrowEmissionsAPR = (borrowEmissionsPerAsset * blndPrice) / price;
      }

      let totalSupply = reserve.totalSupplyFloat() * price;
      let totalBorrow = reserve.totalLiabilitiesFloat() * price;
      const maxUtil =
        reserve.config.max_util !== undefined
          ? FixedMath.toFloat(BigInt(reserve.config.max_util), 7)
          : 1;
      const availableBorrowUsd = Math.max(
        Math.min(totalSupply - totalBorrow, totalSupply * maxUtil - totalBorrow),
        0
      );
      const url = `https://mainnet.blend.capital/dashboard/?poolId=${poolId}`;

      pools.push({
        pool: `${pool.id}-${reserve.assetId}-stellar`.toLowerCase(),
        chain: formatChain('stellar'),
        project: 'blend-pools-v2',
        symbol: coin.symbol,
        tvlUsd: totalSupply - totalBorrow,
        //Estimated weekly compounding
        apyBase: reserve.supplyApr * 100,
        apyReward: supplyEmissionsAPR * 100,
        underlyingTokens: [reserve.assetId],
        rewardTokens: borrowEmissionsAPR || supplyEmissionsAPR ? [BLND_ID] : [],
        totalSupplyUsd: totalSupply,
        totalBorrowUsd: totalBorrow,
        availableBorrowUsd,
        borrowable:
          reserve.config.enabled &&
          reserve.config.l_factor > 0,
        // Estimated daily compounding
        apyBaseBorrow: reserve.estBorrowApy * 100,
        borrowToken: reserve.assetId,
        routeGroupKey: poolId.toLowerCase(),
        apyRewardBorrow: borrowEmissionsAPR * 100,
        ltv: FixedMath.toFloat(BigInt(reserve.config.c_factor), 7),
        poolMeta: `${pool.metadata.name} Pool`,
        url,
      });
    }
  }
  return pools;
};

const loadPool = async (poolId, blndPrice) => {
  try {
    return await getApy(poolId, blndPrice);
  } catch (e) {
    if (BLEND_POOLS.includes(poolId)) {
      throw e; // Alert on a pool we expected to load
    } else {
      console.error(`blend-pools-v2: pool ${poolId} skipped: ${e.message}`);
      return []; // Probably a new pool rotated in, skip it to not fail working pools
    }
  }
};

const apy = async () => {
  const poolIds = await getPoolIds();
  let pools = [];
  const data = await getPriceApiData('/prices/current/coingecko:blend');
  for (const poolId of poolIds) {
    const poolApys = await loadPool(
      poolId,
      data.coins['coingecko:blend'].price
    );
    pools.push(...poolApys);
  }
  return pools;
};

module.exports = {
  protocolId: '6122',
  apy,
};
