const axios = require('axios');

const utils = require('../utils');
const { EstimatedFees } = require('./estimateFee');
const { getAlbAprs, chainIds } = require('./albReward');
const calls = require('./calls');

const chain = 'base';

const fetchAndCombineAPR = async (chain, stablecoins) => {
  const { albPools, pools } = await topLvl(chain, stablecoins);
  const volumeUsd7dByPool = Object.fromEntries(
    albPools.map((p) => [p.pool.toLowerCase(), p.volumeUsd7d])
  );
  const bunniAPRResults = await getAlbAprs(chain, volumeUsd7dByPool, pools);

  const combinedResults = [];

  albPools.forEach((albPool) => {
    const bunniAPR = bunniAPRResults.find((bunni) => bunni.pool === albPool.pool);

    combinedResults.push({
      ...albPool,
      apyBase: albPool.apyBase,
      apyReward: albPool.apyReward || 0,
      rewardTokens: albPool.rewardTokens || [],
      underlyingTokens: albPool.underlyingTokens,
    });

    if (bunniAPR) {
      combinedResults.push({
        ...albPool,
        pool: bunniAPR.bunniToken,
        apyBase: bunniAPR.apyBase,
        tvlUsd: bunniAPR.tvlUsd,
        apyReward: bunniAPR.apyReward,
        rewardTokens: bunniAPR.rewardTokens || [],
        poolMeta: bunniAPR.poolMeta,
        underlyingTokens: albPool.underlyingTokens,
      });
    }
  });

  bunniAPRResults.forEach((bunniAPR) => {
    if (!combinedResults.find((r) => r.pool === bunniAPR.bunniToken)) {
      combinedResults.push({
        pool: bunniAPR.bunniToken,
        chain: bunniAPR.chain,
        symbol: bunniAPR.symbol,
        project: bunniAPR.project,
        apyBase: bunniAPR.apyBase,
        apyReward: bunniAPR.apyReward,
        rewardTokens: bunniAPR.rewardTokens,
        underlyingTokens: bunniAPR.underlyingTokens,
        url: bunniAPR.url,
        tvlUsd: bunniAPR.tvlUsd,
        poolMeta: bunniAPR.poolMeta,
      });
    }})

  return combinedResults;
};

const topLvl = async (chainString, stablecoins) => {
  const rawPools = await calls.getAllPools();
  const pools = await calls.getPoolsWithState(rawPools);
  const pricedPools = await utils.tvl(pools, chainString);

  const filteredPools = pricedPools
    .filter((p) => p.totalValueLockedUSD >= utils.MIN_TVL_USD)
    .sort((a, b) => b.totalValueLockedUSD - a.totalValueLockedUSD)
    .slice(0, 100);

  const volumes = await calls.getPoolVolumes(filteredPools);
  for (const p of filteredPools) {
    const volume = volumes[p.id] || { volumeUSD1d: 0, volumeUSD7d: 0 };
    p.volumeUSD1d = volume.volumeUSD1d;
    p.volumeUSD7d = volume.volumeUSD7d;
    p.volumeUSD = volume.volumeUSD7d;
  }

  const dataPrior1d = filteredPools.map((p) => ({
    id: p.id,
    volumeUSD: p.volumeUSD7d - p.volumeUSD1d,
  }));
  const dataPrior7d = filteredPools.map((p) => ({
    id: p.id,
    volumeUSD: 0,
  }));

  let dataNow = filteredPools.map((p) => {
    const symbol = `${p.token0.symbol}-${p.token1.symbol}`;
    const stablecoin = utils.checkStablecoin(
      { ...p, symbol: utils.formatSymbol(symbol) },
      stablecoins
    );
    return {
      ...p,
      symbol,
      stablecoin,
    };
  });

  dataNow = dataNow.map((el) =>
    utils.apy(el, dataPrior1d, dataPrior7d, 'v3')
  );

  const enableV3Apy = true;
  if (enableV3Apy) {
    dataNow = dataNow.map((p) => ({
      ...p,
      token1_in_token0: p.price1 / p.price0,
    }));

    const investmentAmount = 1e5;
    const pct = 0.3;
    const pctStablePool = 0.001;

    dataNow = dataNow.map((p) => {
      if (!p.liquidity) {
        console.log(`No pool liquidity found for ${p.id}`);
        return { ...p, estimatedFee: null, apy7d: null };
      }

      const delta = p.stablecoin ? pctStablePool : pct;
      const priceAssumption = p.stablecoin ? 1 : p.token1_in_token0;

      const estimatedFee = EstimatedFees(
        priceAssumption,
        [p.token1_in_token0 * (1 - delta), p.token1_in_token0 * (1 + delta)],
        p.price1,
        p.price0,
        investmentAmount,
        p.token0.decimals,
        p.token1.decimals,
        p.feeTier,
        p.volumeUSD7d,
        p.feeProtocol,
        p.liquidity
      );

      const apy7d = ((estimatedFee * 52) / investmentAmount) * 100;

      return { ...p, estimatedFee, apy7d };
    });
  }

  const albPools = dataNow.map((p) => {
    const poolMeta = `${p.feeTier / 1e4}%`;
    const underlyingTokens = [p.token0.id, p.token1.id];
    const token0 = underlyingTokens[0];
    const token1 = underlyingTokens[1];
    const chainId = chainIds[chainString].id;
    const feeTier = Number(poolMeta.replace('%', '')) * 10000;
    const url = `https://app.alienbase.xyz/add/${token0}/${token1}/${feeTier}?chainId=${chainId}`;

    return {
      pool: p.id,
      chain: utils.formatChain(chainString),
      project: 'alien-base-v3',
      poolMeta,
      symbol: p.symbol,
      tvlUsd: p.totalValueLockedUSD,
      apyBase: p.apy1d,
      apyBase7d: p.apy7d,
      underlyingTokens,
      url,
      volumeUsd1d: p.volumeUSD1d,
      volumeUsd7d: p.volumeUSD7d,
    };
  });

  return { albPools, pools: filteredPools };
};

const main = async () => {
  const stablecoins = (
    await axios.get(
      utils.proUrl('/stablecoins/stablecoins?includePrices=true')
    )
  ).data.peggedAssets.map((s) => s.symbol.toLowerCase());
  if (!stablecoins.includes('eur')) stablecoins.push('eur');
  if (!stablecoins.includes('3crv')) stablecoins.push('3crv');

  const combinedResults = await fetchAndCombineAPR(chain, stablecoins);

  return combinedResults.flat().filter((p) => utils.keepFinite(p));
};

module.exports = {
  protocolId: '3888',
  timetravel: false,
  apy: main,
};
