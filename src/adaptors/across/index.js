const sdk = require('@defillama/sdk');
const axios = require('axios');
const { ethers } = require('ethers');

const utils = require('../utils');
const { SECONDS_PER_YEAR, contracts, tokens } = require('./constants');

const fixedPoint = ethers.utils.parseUnits('1');

const rewardApr = (underlyingToken, stakingPool, rewardToken) => {
  const { enabled, baseEmissionRate, cumulativeStaked } = stakingPool;

  if (!enabled) return 0.0;

  // without both prices there is no reward apr to compute
  if (underlyingToken.price == null || rewardToken?.price == null) return 0.0;

  const underlyingTokenPrice = ethers.utils.parseUnits(
    underlyingToken.price.toString()
  );
  const rewardTokenPrice = ethers.utils.parseUnits(
    rewardToken.price.toString()
  );

  // Normalise to 18 decimals and convert LP token => underlying token.
  const cumulativeStakedUsd = ethers.utils
    .parseUnits(cumulativeStaked)
    .mul(ethers.utils.parseUnits('1', 18 - underlyingToken.decimals).toString())
    .mul(underlyingToken.exchangeRateCurrent)
    .div(fixedPoint)
    .mul(underlyingTokenPrice)
    .div(fixedPoint);

  const rewardsPerYearUsd = ethers.utils
    .parseUnits(baseEmissionRate)
    .mul(ethers.utils.parseUnits('1', 18 - rewardToken.decimals).toString())
    .mul(SECONDS_PER_YEAR.toString())
    .mul(rewardTokenPrice)
    .div(fixedPoint);

  const apr = ethers.utils.formatUnits(
    rewardsPerYearUsd.mul('100').mul(fixedPoint).div(cumulativeStakedUsd)
  );

  return Number(apr);
};

const queryLiquidityPool = async (l1TokenAddr) => {
  return (await axios.get(`https://across.to/api/pools?token=${l1TokenAddr}`))
    .data;
};

const queryLiquidityPools = async (l1TokenAddrs) => {
  const pools = await Promise.all(
    l1TokenAddrs.map((l1TokenAddr) => queryLiquidityPool(l1TokenAddr))
  );

  return Object.fromEntries(
    pools.map((pool, i) => {
      return [l1TokenAddrs[i].toLowerCase(), pool];
    })
  );
};

const apy = async () => {
  // Note lpTokenAddrs is included in the Across API /pools response. These
  // LP token addresses are however hardcoded in constants so that the staking
  // pool lookups can occur in parallel with all other external lookups.
  const tokenAddrs = Object.values(tokens).map((token) => token.address);
  const lpTokenAddrs = Object.values(tokens).map((token) => token.lpAddress);

  const [totalSupplyRes, decimalsRes] = await Promise.all(
    ['erc20:totalSupply', 'erc20:decimals'].map(
      async (m) =>
        await sdk.api.abi.multiCall({
          calls: lpTokenAddrs.map((i) => ({ target: i })),
          abi: m,
        })
    )
  );
  const totalSupply = totalSupplyRes.output.map((o) => o.output);
  const decimals = decimalsRes.output.map((o) => o.output);

  const keys = tokenAddrs.map((addr) => `ethereum:${addr}`).join();
  const tokenPrices = (await utils.getPriceApiData(`/prices/current/${keys}`)).coins;

  const liquidityPools = await queryLiquidityPools(tokenAddrs);

  const { address, abi } = contracts.AcceleratedDistributor;
  const rewardToken = (
    await sdk.api.abi.call({
      target: address,
      abi: abi.find((m) => m.name === 'rewardToken'),
    })
  ).output.toLowerCase();

  const stakingTokens = (
    await sdk.api.abi.multiCall({
      calls: lpTokenAddrs.map((i) => ({ target: address, params: i })),
      abi: abi.find((m) => m.name === 'stakingTokens'),
    })
  ).output.map((o, i) => o.output);

  const pools = Object.entries(tokens).map((token, i) => {
    const underlying = token[1].address;

    const underlyingPrice = tokenPrices[`ethereum:${underlying}`]?.price;

    // an LP token is worth exchangeRateCurrent underlying tokens, not one
    const exchangeRate = liquidityPools[underlying].exchangeRateCurrent / 1e18;
    const tvlUsd =
      (underlyingPrice * totalSupply[i] * exchangeRate) / 10 ** decimals[i];

    const apyReward = rewardApr(
      {
        ...token,
        price: underlyingPrice,
        exchangeRateCurrent: liquidityPools[underlying].exchangeRateCurrent,
        decimals: decimals[i],
      },
      stakingTokens[i],
      tokenPrices[`ethereum:${rewardToken}`]
    );

    return {
      pool: token[1].lpAddress,
      chain: 'Ethereum',
      project: 'across',
      symbol: token[0],
      tvlUsd,
      underlyingTokens: [underlying],
      apyBase: Number(liquidityPools[underlying].estimatedApy) * 100,
      apyReward: apyReward > 0 ? apyReward : 0,
      rewardTokens: apyReward > 0 ? [rewardToken] : null,
    };
  });

  // a token the price api does not know gives a NaN tvl: leave that pool out
  return pools.filter((p) => utils.keepFinite(p));
};

module.exports = {
  protocolId: '1207',
  timetravel: false,
  apy,
  url: 'https://across.to/pool',
};
