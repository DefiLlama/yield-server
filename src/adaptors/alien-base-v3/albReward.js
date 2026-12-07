const abiMcV3 = require('./masterchefv3.json');
const { getBunniVaultsForPool, getPricePerFullShare, getProtocolFee, getPoolData, getTokensForPool, getTotalSupply, getReservesForBunniVault } = require('./calls');

const utils = require('../utils');
const sdk = require('@defillama/sdk');
const { fetchPoolsFromSubgraph, fetchTokenPricesFromSubgraph } = require('./subgraphCalls');

const ALB = {
  base: '0x1dd2d631c92b1acdfcdd51a0f7145a50130050c4',
};

// Farm rewards moved off the retired masterchef onto the Distributor. Its poolInfo
// keeps the old tuple but allocPoint is always 0; the live rate is poolRewardsPerSec.
const DISTRIBUTOR = '0xe98af15fdc6f64ef81e53e0ae8ac8da31c577fc4';
const NEW_ALB = '0x1b23704e3f4bc7081fb00cec582183e3fe43cef7';

const payingRate = (rate) => {
  if (rate === undefined || rate === null) return false;
  const text = rate.toString();
  if (text.includes('e') || text.includes('E') || text.includes('.')) return Number(text) > 0;
  try {
    return BigInt(text) > 0n;
  } catch {
    return false;
  }
};

const chainIds = {
  base: {
    id: 8453,
    abi: abiMcV3,
  },
};

const getFarmApyReward = (pid, tvlUsd, chain, prices, subgraphPrices, rewards) => {
  const { addresses, symbols, decimals, rewardsPerSec } = rewards;

  let apyReward = 0;
  const SECONDS_IN_YEAR = 31536000;

  for (let i = 0; i < addresses.length; i++) {
    const tokenAddress = addresses[i];
    const rewardPerSec = rewardsPerSec[i];
    const tokenDecimals = decimals[i];

    const tokenPrice = prices[`${chain}:${tokenAddress.toLowerCase()}`]?.price || subgraphPrices[tokenAddress.toLowerCase()]?.derivedUSD || 0;

    const yearlyRewardUsd = (rewardPerSec / Math.pow(10, tokenDecimals)) * SECONDS_IN_YEAR * tokenPrice;

    apyReward += (yearlyRewardUsd / tvlUsd) * 100;
  }

  return { apyReward, rewardTokens: addresses };
};

const calculateApyBase = (avgVolume, liquidity, totalSupply, poolLiquidity, fee, protocolFee, totalUsd) => {
  // console.log('We are calculating APY with the following parameters: ', {
  //   avgVolume,
  //   liquidity,
  //   totalSupply,
  //   poolLiquidity,
  //   fee,
  //   protocolFee,
  // });
  const liqRatio = (liquidity * totalSupply) / poolLiquidity / 1e18;
  return (
    ((avgVolume *
      365 *
      (Number(fee) / 1e6) *
      liqRatio *
      (1 - protocolFee)) /
      totalUsd) *
    100
  );
};

const mapInBatches = async (items, batchSize, fn) => {
  const results = [];
  for (let i = 0; i < items.length; i += batchSize) {
    results.push(...(await Promise.all(items.slice(i, i + batchSize).map(fn))));
  }
  return results;
};

const processPoolInfos = async (poolInfos, volumeUsd7dByPool) => {
  const pools = await fetchPoolsFromSubgraph();
  const {protocolFee, newProtocolFee} = await getProtocolFee();

  const allTokens = [
    ...new Set(pools.map((p) => [p.token0, p.token1]).flat()),
    ...poolInfos.flatMap((pool) => (pool.rewards?.addresses || []).map((id) => ({ id }))),
  ];

  const { albPrice, prices } = await getBaseTokensPrice(allTokens, 'base');
  const subgraphPrices = await fetchTokenPricesFromSubgraph();

  const poolsWithVaults = (
    await mapInBatches(pools, 10, async (pool) => ({
      pool,
      bunniVaults: await getBunniVaultsForPool(pool.id),
    }))
  ).filter(({ bunniVaults }) => bunniVaults.length);

  const results = await mapInBatches(poolsWithVaults, 5, async ({ pool, bunniVaults }) => {
    const avgVolumeUsd =
      (volumeUsd7dByPool[pool.id.toLowerCase()] ?? 0) / 7;

    const [tokens, poolData] = await Promise.all([
      getTokensForPool(pool.id, 'base'),
      getPoolData(pool.id, 'base'),
    ]);

    if (!tokens) {
      console.log(`Could not find tokens for pool ${pool.id}`);
      return [];
    }

    if (!poolData) {
      console.log(`Could not find pool data for pool ${pool.id}`);
      return [];
    }

    const { slot0, fee, liquidity } = poolData;

    const token0Price = prices[`base:${tokens.token0.address?.toLowerCase()}`]?.price || subgraphPrices[tokens.token0.address?.toLowerCase()]?.derivedUSD || 0;
    const token1Price = prices[`base:${tokens.token1.address?.toLowerCase()}`]?.price || subgraphPrices[tokens.token1.address?.toLowerCase()]?.derivedUSD || 0;
    const symbol = prices[`base:${tokens.token0.address?.toLowerCase()}`]?.symbol + '-' + prices[`base:${tokens.token1.address?.toLowerCase()}`]?.symbol;

    const poolResults = await Promise.all(
      bunniVaults.map(async (bunniVault) => {
        const matchingPoolInfo = poolInfos.find(
          (info) => info.lpToken?.toLowerCase() === bunniVault.bunniToken?.toLowerCase()
        );
        const [pricePerShare, totalSupply, reserves] = await Promise.all([
          getPricePerFullShare(bunniVault),
          getTotalSupply(bunniVault.bunniToken, 'base'),
          getReservesForBunniVault(bunniVault, tokens.token0.decimals, tokens.token1.decimals),
        ]);

      if (!pricePerShare) {
        console.log(`Could not find price per share for pool ${bunniVault.poolAddress}`);
        return null;
      }

      if (!reserves) {
        console.log(`Could not find reserves for pool ${bunniVault.poolAddress}`);
        return null;
      }

      const currentTick = slot0.tick;
      const isInRange = (Number(currentTick) >= Number(bunniVault.tickLower)) && (Number(currentTick) <= Number(bunniVault.tickUpper));

      const token0USDValue = reserves.reserve0 * token0Price;
      const token1USDValue = reserves.reserve1 * token1Price;
      const totalUSDValue = token0USDValue + token1USDValue;

      const apyBase = isInRange
        ? calculateApyBase(
            avgVolumeUsd,
            Number(pricePerShare.liquidity),
            Number(totalSupply),
            Number(liquidity),
            Number(fee),
            protocolFee,
            totalUSDValue
          )
        : 0;

      let extraApy = 0;

      if (matchingPoolInfo && matchingPoolInfo?.rewards) {
        const { apyReward, rewardTokens } = getFarmApyReward(
          matchingPoolInfo.pid,
          totalUSDValue,
          'base',
          prices,
          subgraphPrices,
          matchingPoolInfo.rewards
        );
        extraApy = apyReward;
      }
      const tickRange = Number(bunniVault.tickUpper) - Number(bunniVault.tickLower);
      let poolMeta = '';
      if (
        Math.abs(Number(bunniVault.tickLower) + 887272) <= 1000 &&
        Math.abs(Number(bunniVault.tickUpper) - 887272) <= 1000
      ) {
        poolMeta = 'Infinite';
      } else if (tickRange > 10000) {
        poolMeta = 'Wide';
      } else if ((tickRange >= 3000 && tickRange <= 10000)) {
        poolMeta = 'Narrow';
      } else if (tickRange < 3000) {
        poolMeta = 'Ultra Narrow';
      }

      if (totalUSDValue <= 0) return null;

      return {
        pool: bunniVault.poolAddress,
        bunniToken: bunniVault.bunniToken,
        chain: 'base',
        symbol,
        project: 'alien-base-v3',
        apyBase,
        apyReward: extraApy,
        rewardTokens: matchingPoolInfo?.rewards?.addresses || [],
        underlyingTokens: [tokens.token0.address, tokens.token1.address],
        url: `https://app.alienbase.xyz/add/${tokens.token0.address}/${tokens.token1.address}`,
        tvlUsd: totalUSDValue,
        poolMeta,
      };
      // console.log(`For the bunni token ${bunniVault.bunniToken}, APY: ${apyBase.toFixed(2)}%`);
      // if (matchingPoolInfo?.rewards) {
      //   console.log(`For the bunni token ${bunniVault.bunniToken}, EXTRA APY Reward: ${extraApy?.toFixed(2)}%`);
      // }
      })
    );

    return poolResults.filter(Boolean);
  });

  return results.flat();
};


const getAlbAprs = async (chain, volumeUsd7dByPool = {}) => {
  if (chainIds[chain] === undefined) return [];

  const abi = chainIds[chain].abi;
  const poolLength = await sdk.api.abi
    .call({
      abi: abi.find((m) => m.name === 'poolLength'),
      target: DISTRIBUTOR,
      chain,
    })
    .then((o) => Number(o.output));

  // Pid 0 is a real farm here. The old masterchef skip does not apply: that pid was ALB
  // staking, and on the Distributor it is the full-range ALB/WETH vault.
  const pids = Array.from({ length: poolLength }, (_, i) => i);
  if (pids.length === 0) return processPoolInfos([], volumeUsd7dByPool);

  const calls = pids.map((pid) => ({ target: DISTRIBUTOR, params: [pid] }));
  const [poolInfo, poolRewards] = await Promise.all([
    sdk.api.abi.multiCall({
      abi: abi.find((m) => m.name === 'poolInfo'),
      calls,
      chain,
    }),
    sdk.api.abi.multiCall({
      abi: abi.find((m) => m.name === 'poolRewardsPerSec'),
      calls,
      chain,
    }),
  ]);

  // One stake token can have more than one pool. Sum the streams that are actually paying.
  const byToken = new Map();
  pids.forEach((pid, index) => {
    const info = poolInfo.output[index]?.output;
    const rewards = poolRewards.output[index]?.output;
    if (!info?.lpToken || !rewards?.addresses?.length) return;

    const live = rewards.addresses
      .map((address, i) => ({
        address,
        symbol: rewards.symbols?.[i],
        decimals: rewards.decimals?.[i],
        rate: rewards.rewardsPerSec?.[i],
      }))
      .filter((reward) => payingRate(reward.rate));
    if (!live.length) return;

    const key = info.lpToken.toLowerCase();
    const existing = byToken.get(key) || {
      lpToken: info.lpToken,
      pid,
      rewards: { addresses: [], symbols: [], decimals: [], rewardsPerSec: [] },
    };
    for (const reward of live) {
      existing.rewards.addresses.push(reward.address);
      existing.rewards.symbols.push(reward.symbol);
      existing.rewards.decimals.push(reward.decimals);
      existing.rewards.rewardsPerSec.push(reward.rate);
    }
    byToken.set(key, existing);
  });

  return processPoolInfos([...byToken.values()], volumeUsd7dByPool);
};

const getBaseTokensPrice = async (allTokens, chain) => {
  const priceKeys = {
    alb: ALB.base,
    albNew: NEW_ALB,
  };

  const tokenIds = [
    ...Object.values(priceKeys).map((t) => `base:${t}`),
    ...allTokens.map((t) => t?.id && `${chain}:${t.id}`),
  ]
    .filter(Boolean)
    .map((id) => id.toLowerCase());

  const uniqueTokenIds = [...new Set(tokenIds)];
  const prices = {};
  const maxSize = 50;

  for (let i = 0; i < uniqueTokenIds.length; i += maxSize) {
    const ids = uniqueTokenIds
      .slice(i, i + maxSize)
      .join(',')
      .replaceAll('/', '');
    const { coins } = await utils.getPriceApiData(`/prices/current/${ids}`);
    Object.assign(prices, coins);
  }

  const albriceData = prices[`base:${priceKeys.alb}`];

  const albId = `${chain}:${ALB[chain]}`;

  if (ALB[chain] && !prices[albId]) {
    prices[albId] = albriceData;
  }

  return { albPrice: albriceData.price, prices };
};

module.exports = {
  getAlbAprs,
  ALB,
  chainIds,
  getBaseTokensPrice,
};
