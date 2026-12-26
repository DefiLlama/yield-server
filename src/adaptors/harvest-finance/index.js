const axios = require('axios');
const sdk = require('@defillama/sdk');

const utils = require('../utils');
// no longer needed, see note below
const farmsUrl =
  'https://api.harvest.finance/vaults?key=41e90ced-d559-4433-b390-af424fdc76d6';
const poolsUrl =
  'https://api.harvest.finance/pools?key=41e90ced-d559-4433-b390-af424fdc76d6';
const statsUrl =
  'https://api.harvest.finance/token-stats?key=41e90ced-d559-4433-b390-af424fdc76d6';
const harvestFusdcVaults = [
  { chain: 'base', address: '0x904af90069d4485617d795bcefb2e31e47e259cf' },
  { chain: 'ethereum', address: '0x47b8cdae3bceb0da3236acf2b288a01a81672acc' },
];
const apyWindowDays = 7;
const apyWindowSeconds = apyWindowDays * 24 * 60 * 60;
const pricePerFullShareAbi =
  'function getPricePerFullShare() view returns (uint256)';
const chains = {
  eth: 'ethereum',
  matic: 'polygon',
  arbitrum: 'arbitrum',
  base: 'base',
};
const url_config = {
  eth: 'ethereum',
  matic: 'polygon',
  arbitrum: 'arbitrum',
  base: 'base',
}

function aggregateBaseApys(farm, poolsResponse) {
  const farmApy = farm.estimatedApy;
  const selectedPools = poolsResponse.filter(
    (p) => p.contractAddress == farm.rewardPool
  );
  if (selectedPools.length == 0) return Number(farmApy);
  const pool = selectedPools[0];
  const poolApy = Number(pool.tradingApy);

  return Number(farmApy) + Number(poolApy);
}

function aggregateRewardApys(farm, poolsResponse) {
  const selectedPools = poolsResponse.filter(
    (p) => p.contractAddress == farm.rewardPool
  );
  if (selectedPools.length == 0) return null;
  const pool = selectedPools[0];
  const rewardApy = pool.rewardAPY.reduce((a, b) => Number(a) + Number(b), 0);

  return Number(rewardApy) > 0 ? Number(rewardApy) : null;
}

async function getRealisedApy7d(timestamp, chain, vaultAddress) {
  try {
    const [blockNow, block7d] = await utils.getBlocksByTime(
      [timestamp, timestamp - apyWindowSeconds],
      chain
    );
    const [now, past] = await Promise.all(
      [blockNow, block7d].map((block) =>
        sdk.api.abi.call({
          abi: pricePerFullShareAbi,
          target: vaultAddress,
          chain,
          block,
        })
      )
    );
    const ratio = Number(now.output) / Number(past.output);
    const apy = (ratio ** (365 / apyWindowDays) - 1) * 100;
    return Number.isFinite(apy) && apy > -100 ? apy : null;
  } catch (error) {
    console.error(
      `harvest-finance: realised 7d apy unavailable for ${chain}:${vaultAddress}:`,
      error
    );
    return null;
  }
}

async function apy(timestamp) {
  let allVaults = [];
  let specialVaults = [];

  const farmsResponse = (await axios.get(farmsUrl)).data;
  const poolsResponse = (await axios.get(poolsUrl)).data;
  const statsResponse = (await axios.get(statsUrl)).data;
  const timestampNow = timestamp || Math.floor(Date.now() / 1000);
  const realisedFusdcApys = new Map(
    await Promise.all(
      harvestFusdcVaults.map(async ({ chain, address }) => [
        address,
        await getRealisedApy7d(timestampNow, chain, address),
      ])
    )
  );

  let specialVaultIds = ['farm-grain', 'farm-weth'];
  specialVaults = specialVaultIds.map((vaultId) => {
    const selectedPools = poolsResponse['eth'].filter((p) => p.id == vaultId);
    if (selectedPools.length == 0) return null;
    const pool = selectedPools[0];
    const rewardApy = pool.rewardAPY.reduce((a, b) => Number(a) + Number(b), 0);

    return {
      pool: pool.contractAddress,
      chain: 'Ethereum',
      project: 'harvest-finance',
      symbol: vaultId.replace(/[{()}]/g, ''),
      tvlUsd:
        vaultId === 'farm-weth'
          ? Number(pool.lpTokenData.liquidity)
          : Number(pool.totalValueLocked),
      apyBase: pool.tradingApy,
      apyReward: Number(rewardApy) > 0 ? Number(rewardApy) : null,
      rewardTokens: Number(rewardApy) > 0 ? pool.rewardTokens : null,
    };
  });
  // for binance inactive !== true
  for (let chain of Object.keys(chains)) {
    const activeFarms = Object.values(farmsResponse[chain]).filter(
      (v) => !v?.inactive
    );
    const farms = activeFarms.map((v) => {
      const selectedPools = poolsResponse[chain].filter(
        (p) => p.contractAddress == v.rewardPool
      );
      let rewardTokens;
      if (selectedPools.length == 0) {
        rewardTokens = null;
      } else {
        const pool = selectedPools[0];
        rewardTokens =
          pool.rewardTokens &&
          aggregateRewardApys(v, poolsResponse[chain]) != null
            ? pool.rewardTokens.flat()
            : null;
      }

      let apyBase, tvlUsd;
      if (v.vaultAddress === '0x1571eD0bed4D987fe2b498DdBaE7DFA19519F651') {
        //It's special vault for iFarm
        apyBase = Number(statsResponse.historicalAverageProfitSharingAPY);
        const iFarmPools = poolsResponse['eth'].filter(
          (p) => p.id == 'profit-sharing-farm'
        );
        tvlUsd = Number(iFarmPools[0].totalValueLocked);
      } else {
        apyBase = aggregateBaseApys(v, poolsResponse[chain]);
        tvlUsd = Number(v.totalValueLocked);
      }
      return {
        pool: v.vaultAddress,
        chain: utils.formatChain(chains[chain]),
        project: 'harvest-finance',
        symbol: v.tokenNames.join('-'),
        tvlUsd,
        apyBase,
        apyReward: aggregateRewardApys(v, poolsResponse[chain]),
        rewardTokens,
        underlyingTokens: v.tokenAddress ? [v.tokenAddress] : undefined,
        poolMeta: v.platform ? `${v.platform[0]}` : null,
        url: `https://app.harvest.finance/${url_config[chain]}/${v.vaultAddress}`,
      };
    });

    allVaults = [...allVaults, ...farms];
  }

  allVaults = [...allVaults, ...specialVaults].filter((i) => Boolean(i));
  for (const pool of allVaults) {
    const realisedApy7d = realisedFusdcApys.get(pool.pool?.toLowerCase());
    if (realisedApy7d != null) {
      pool.apyBase = realisedApy7d;
      pool.apyBase7d = realisedApy7d;
    }
  }

  return (
    allVaults
      .filter((p) => utils.keepFinite(p))
      // getting a conflict on that particular pool, removing for now until i know why
      .filter(
        (p) =>
          ![
            '0xE4E6055A7eB29F2Fa507ba7f8c4FAcc0C5ef9a2A',
            '0xd7b17297B9884Aa73BF5E6e39e3cEC107ffe6b17',
          ].includes(p.pool)
      )
  );
}

module.exports = {
  protocolId: '112',
  timetravel: false,
  apy,
};
