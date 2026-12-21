const sdk = require('@defillama/sdk');
const axios = require('axios');
const { default: BigNumber } = require('bignumber.js');

const utils = require('../utils');
const { addMerklRewardApy } = require('../merkl/merkl-additional-reward');

const {
  API_CORE_BASE_URL,
  CRV_API_BASE_URL,
  CRV_API_BASE_URL_V1,
  CRV_POOL_BLACKLIST_URL,
  BLOCKCHAINIDS,
  BLOCKCHAINID_TO_REGISTRIES,
  OVERRIDE_DATA,
} = require('./config');

const { callSoroban, sorobanRpc, parseScVal } = sdk.chains.stellar;

const assetTypeMapping = {
  btc: 'ethereum:0x2260fac5e5542a773aa44fbcfedf7c193bc2c599',
  eth: 'ethereum:0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
};

const sanitizeText = (value) =>
  typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim() : value;

const THREE_CRV_ADDRESS = '0x6c3F90f043a72FA612cbac8115EE7e52BDe6E490';

// Curve's API sometimes misprices a coin by an order of magnitude (Polygon
// amWBTC/amWETH ~33x and stMATIC ~11x too low in Dec 2026), which corrupts
// pool.usdTotal. When a coin's Curve price is more than MAX_PRICE_DEVIATION
// away from a confident coins.llama.fi price, the coins price is used instead.
const MAX_PRICE_DEVIATION = 3;
const MIN_PRICE_CONFIDENCE = 0.9;
const COINS_CHAIN = { avalanche: 'avax' };

const getLlamaPrices = async (blockchainId, pools) => {
  const chain = COINS_CHAIN[blockchainId] ?? blockchainId;
  const keyOf = (coin) => `${chain}:${String(coin.address).toLowerCase()}`;
  const keys = [
    ...new Set(
      pools.flatMap((pool) =>
        [...(pool.coins ?? []), ...(pool.underlyingCoins ?? [])].map(keyOf)
      )
    ),
  ];
  const prices = await utils.getPriceApiCoins(keys).catch((error) => {
    console.error(`curve-dex: ${blockchainId} coins prices failed`, error?.message);
    return {};
  });
  return (coin) => prices[keyOf(coin)];
};

// Sum coin balances in USD, swapping in the coins.llama.fi price for any coin
// whose Curve price is off by more than MAX_PRICE_DEVIATION.
const sumCoinsUsd = (coins, llamaPrice) => {
  let repriced = false;
  const tvlUsd = coins.reduce((sum, coin) => {
    const balance = Number(coin.poolBalance) / 10 ** Number(coin.decimals);
    let price = Number(coin.usdPrice);
    const llama = llamaPrice(coin);
    if (
      price > 0 &&
      llama?.price > 0 &&
      (llama.confidence ?? 1) >= MIN_PRICE_CONFIDENCE
    ) {
      const ratio = llama.price / price;
      if (ratio > MAX_PRICE_DEVIATION || ratio < 1 / MAX_PRICE_DEVIATION) {
        price = llama.price;
        repriced = true;
      }
    }
    if (!Number.isFinite(balance) || !Number.isFinite(price)) return sum;
    return sum + balance * price;
  }, 0);
  return Number.isFinite(tvlUsd) && tvlUsd > 0
    ? { tvlUsd, repriced }
    : undefined;
};

// Curve's API can value a base-pool LP token at par (crvRenWSBTC ~ 1 BTC) on
// some days and at the base pool's depegged underlying composition on others,
// which makes pool.usdTotal for the metapools that hold it jump ~10x.
// Value those pools from the underlying coin balances instead.
const getUnderlyingTvlUsd = (pool, llamaPrice) => {
  if (!pool.coins?.some((c) => c.isBasePoolLpToken)) return;
  if (!Array.isArray(pool.underlyingCoins) || !pool.underlyingCoins.length) return;
  return sumCoinsUsd(pool.underlyingCoins, llamaPrice);
};

// Value a pool from its own coins when one of them is mispriced by Curve.
const getRepricedTvlUsd = (pool, llamaPrice) => {
  const result = sumCoinsUsd(pool.coins ?? [], llamaPrice);
  return result?.repriced ? result.tvlUsd : undefined;
};

const crv = {
  ethereum: '0xD533a949740bb3306d119CC777fa900bA034cd52',
  arbitrum: '0x11cDb42B0EB46D95f990BeDD4695A6e3fA034978',
  optimism: '0x0994206dfE8De6Ec6920FF4D779B0d950605Fb53',
  polygon: '0x172370d5Cd63279eFa6d502DAB29171933a610AF',
  avax: '0x249848BeCA43aC405b8102Ec90Dd5F22CA513c06',
  gnosis: '0x712b3d230F3C1c19db860d80619288b1F0BDd0Bd',
  kava: '0x965f84D915a9eFa2dD81b653e3AE736555d945f4',
  fantom: '0x1E4F97b9f9F913c46F1632781732927B9019C68b',
  base: '0x8Ee73c484A26e0A5df2Ee2a4960B789967dd0415',
  fraxtal: '0x331B9182088e2A7d6D3Fe4742AbA1fB231aEcc56',
};

const getBlacklistedPools = async () => {
  try {
    const response = await utils.getData(CRV_POOL_BLACKLIST_URL);
    const blacklist = {};
    for (const { chain, pools } of response?.data ?? []) {
      blacklist[chain] = new Set(pools.map((p) => p.address.toLowerCase()));
    }
    return blacklist;
  } catch (error) {
    console.error('curve-dex: failed to fetch pool blacklist', error?.message);
    return {};
  }
};

const getPools = async (blockchainId) => {
  const poolsByAddress = {};
  for (const registry of BLOCKCHAINID_TO_REGISTRIES[blockchainId]) {
    const uri = `/getPools/${blockchainId}/${registry}`;
    let response;
    try {
      response = await utils.getData(CRV_API_BASE_URL + uri);
    } catch (error) {
      continue;
    }

    if (["monad", "plasma"].includes(blockchainId) && (!response?.success || !response?.data?.poolData?.length)) {
      try {
        response = await utils.getData(API_CORE_BASE_URL + uri);
      } catch {
        continue;
      }
    }

    if (response?.success && response?.data?.poolData?.length) {
      const poolsByAddressForRegistry = Object.fromEntries(
        response.data.poolData.map((pool) => [pool.address, pool])
      );
      Object.assign(poolsByAddress, poolsByAddressForRegistry);
    }
  }
  return poolsByAddress;
};

const getPoolsVolumes = async (blockchainId) => {
  const poolsByAddress = {};
  for (const registry of BLOCKCHAINID_TO_REGISTRIES[blockchainId]) {
    const uri = `/getVolumes/${blockchainId}`;
    let response;
    try {
      response = await utils.getData(CRV_API_BASE_URL_V1 + uri);
    } catch (error) {
      continue;
    }
    if (response?.success && response?.data?.pools?.length) {
      for (const pool of response.data.pools) {
        poolsByAddress[String(pool.address).toLowerCase()] = pool;
      }
    }
  }
  return poolsByAddress;
};

const getSubGraphData = async (blockchainId) => {
  const uri = `/getSubgraphData/${blockchainId}`;
  let response;
  try {
    response = await utils.getData(CRV_API_BASE_URL + uri);
  } catch (error) {
    return {};
  }
  if (response?.success) {
    if (!response.data?.poolList?.length) return {};
    const poolSubgraphsByAddress = Object.fromEntries(
      response.data.poolList.map((pool) => [pool.address, pool])
    );
    return poolSubgraphsByAddress;
  } else {
    return {};
  }
};

const getGaugesByChain = async () => {
  const gaugeUri = '/getAllGauges';
  let gaugeResponse;
  try {
    gaugeResponse = await utils.getData(CRV_API_BASE_URL + gaugeUri);
  } catch (error) {
    return {};
  }

  const blockchainRegExps = BLOCKCHAINIDS.filter(
    (blockchainId) => blockchainId !== 'ethereum'
  ).map((blockchainId) => new RegExp(`^(${blockchainId})-(.+)`));

  const gaugesDataByChain = Object.fromEntries(
    BLOCKCHAINIDS.map((blockchainId) => [blockchainId, {}])
  );

  for (const [gaugeName, gaugeDatum] of Object.entries(gaugeResponse.data)) {
    let match = null;
    for (const re of blockchainRegExps) {
      match = gaugeName.match(re);
      if (match) {
        break;
      }
    }
    // if no match, it's an ethereum gauge
    let blockchainId;
    let _gaugeName;
    if (!match) {
      _gaugeName = gaugeName;
      blockchainId = 'ethereum';
    } else {
      blockchainId = match[1];
      _gaugeName = match[2];
    }
    const _gaugeDatum = Object.assign(
      {
        gaugeName: _gaugeName,
      },
      gaugeDatum
    );
    // gauge address on pools crv API is lowercase
    gaugesDataByChain[blockchainId][_gaugeDatum.gauge.toLowerCase()] =
      _gaugeDatum;
  }

  return gaugesDataByChain;
};

const getMainPoolGaugeRewards = async () => {
  const uri = '/getMainPoolsGaugeRewards';
  let response;
  try {
    response = await utils.getData(CRV_API_BASE_URL + uri);
    if (!response.success) {
      throw "call to '/getMainPoolsGaugeRewards' didn't succeed";
    }
    return response.data.mainPoolsGaugeRewards;
  } catch (error) {
    return {};
  }
};

const getPoolAPR = (pool, subgraph, gauge, crvPrice, underlyingPrices) => {
  if (gauge.is_killed) return 0;
  const crvPriceBN = BigNumber(crvPrice);
  const decimals = BigNumber(1e18);
  const workingSupply = BigNumber(gauge.gauge_data.working_supply).div(
    decimals
  );
  const inflationRate = BigNumber(gauge.gauge_data.inflation_rate).div(
    decimals
  );
  const relativeWeight = BigNumber(
    gauge.gauge_controller.gauge_relative_weight
  ).div(decimals);
  const totalSupply = BigNumber(pool.totalSupply).div(decimals);
  const virtualPrice = BigNumber(subgraph.virtualPrice).div(decimals);
  let poolAPR;
  try {
    if (
      pool.totalSupply &&
      !pool.coinsAddresses.includes(THREE_CRV_ADDRESS) &&
      pool.implementation !== 'metausd-fraxusdc'
    ) {
      poolAPR = inflationRate
        .times(relativeWeight)
        .times(31536000)
        .times(0.4)
        .div(workingSupply)
        .times(totalSupply)
        .div(pool.usdTotalExcludingBasePool)
        .times(crvPrice)
        .times(100);
    } else {
      assetPrice =
        pool.assetTypeName === 'usd'
          ? 1
          : underlyingPrices[assetTypeMapping[pool.assetTypeName]].price;
      poolAPR = crvPriceBN
        .times(inflationRate)
        .times(relativeWeight)
        .times(12614400)
        .div(workingSupply)
        .div(assetPrice)
        .div(virtualPrice)
        .times(100);
    }
  } catch (error) {
    return 0;
  }

  poolAPR = poolAPR.toNumber();

  return Number.isFinite(poolAPR) ? poolAPR : 0;
};

const getPriceCrv = (pools) => {
  //parse through pool coins and return price of crv dao token
  for (const coin of pools.map((pool) => pool.coins).flat()) {
    if (coin.address === '0xD533a949740bb3306d119CC777fa900bA034cd52') {
      return coin.usdPrice;
    }
  }
};

const STELLAR_FACTORY = 'CC2DWZ5RDSC5BZKEDQ5BABNUATX5EFJ4GCOENDXULEDVBHH2OKXFKYS5';
const STELLAR_LEDGERS_PER_DAY = 17280;
const STELLAR_PRUNE_MARGIN_LEDGERS = 10;
const STELLAR_MIN_TVL_USD = 1e4;

const cursorLedger = (cursor) => Number(BigInt(cursor.split('-')[0]) >> 32n);

const stellarLpFees24h = async (pool, coinCount) => {
  const { latestLedger, oldestLedger } = await sorobanRpc('getHealth');
  const filters = [{ type: 'contract', contractIds: [pool] }];
  const since = Date.now() - 24 * 60 * 60 * 1000;
  const fees = Array(coinCount).fill(0n);
  let cursor;

  // getEvents scans a bounded ledger range per request, so a short page is not the end
  for (;;) {
    const page = await sorobanRpc('getEvents', {
      filters,
      pagination: { limit: 200, cursor },
      startLedger: cursor
        ? undefined
        : Math.max(latestLedger - STELLAR_LEDGERS_PER_DAY, oldestLedger + STELLAR_PRUNE_MARGIN_LEDGERS),
    });
    for (const event of page.events) {
      if (new Date(event.ledgerClosedAt) < since) continue;
      const value = parseScVal(event.value);
      if (value.fees)
        value.fees.forEach((fee, i) => (fees[i] += fee - value.admin_fee_cuts[i]));
      else if (value.fee !== undefined)
        fees[parseScVal(event.topic.at(-1))] += value.fee - value.admin_fee_cut;
    }
    if (!page.cursor || page.cursor === cursor || cursorLedger(page.cursor) >= latestLedger) break;
    cursor = page.cursor;
  }

  return fees;
};

const getStellarPools = async () => {
  const poolCount = await callSoroban({ contractId: STELLAR_FACTORY, method: 'pool_count' });
  const pools = [];

  for (let i = 0; i < poolCount; i++) {
    try {
      const { pool, coins, coin_decimals } = await callSoroban({
        contractId: STELLAR_FACTORY,
        method: 'pool_registration',
        args: [i],
      });
      const prices = await utils.getPriceApiCoins(coins.map((coin) => `stellar:${coin}`));
      const priced = coins.map((coin) => prices[`stellar:${coin}`]);
      if (priced.some((coin) => !coin?.price)) continue;

      const toUsd = (amounts) =>
        amounts.reduce(
          (sum, amount, k) => sum + (Number(amount) / 10 ** coin_decimals[k]) * priced[k].price,
          0
        );
      const tvlUsd = toUsd(await callSoroban({ contractId: pool, method: 'get_balances' }));
      if (tvlUsd < STELLAR_MIN_TVL_USD) continue;

      pools.push({
        pool: `${pool}-stellar`,
        chain: utils.formatChain('stellar'),
        project: 'curve-dex',
        symbol: priced.map((coin) => coin.symbol).join('-'),
        tvlUsd,
        apyBase: (toUsd(await stellarLpFees24h(pool, coins.length)) * 365 * 100) / tvlUsd,
        underlyingTokens: coins,
        url: `https://stellar.curve.finance/dex/stellar/pools/${pool}`,
      });
    } catch (error) {
      console.error(`curve-dex: stellar pool ${i} failed`, error?.message);
    }
  }

  return pools;
};

const main = async () => {
  // request promises
  const gaugePromise = getGaugesByChain();
  const extraRewardPromise = getMainPoolGaugeRewards();
  const blockchainToPoolSubgraphPromise = Object.fromEntries(
    BLOCKCHAINIDS.map((blockchainId) => [
      blockchainId,
      getSubGraphData(blockchainId),
    ])
  );
  const blockchainToPoolPromise = Object.fromEntries(
    BLOCKCHAINIDS.map((blockchainId) => [blockchainId, getPools(blockchainId)])
  );
  const blockchainToPoolsVolumesPromise = Object.fromEntries(
    BLOCKCHAINIDS.map((blockchainId) => [blockchainId, getPoolsVolumes(blockchainId)])
  );
  const blacklistPromise = getBlacklistedPools();

  // we need the ethereum data first for the crv prive and await extra query to CG
  const ethereumPools = await blockchainToPoolPromise.ethereum;
  const priceCrv = getPriceCrv(Object.values(ethereumPools));

  // get wbtc and weth price which we use for reward APR in case totalSupply field = 0
  const coins = Object.values(assetTypeMapping).join(',').toLowerCase();
  const underlyingPrices = (await utils.getPriceApiData(`/prices/current/${coins}`)).coins;

  // const celoApy = (
  //   await utils.getData('https://api.curve.fiance/api/getFactoryAPYs-celo')
  // ).data.poolDetails;

  const baseApy = (
    await utils.getData('https://api.curve.finance/api/getFactoryAPYs-base')
  ).data.poolDetails;

  // create feeder closure to fill defillamaPooldata asynchroniously
  const defillamaPooldata = [];
  const feedLlama = async (poolData, blockchainId) => {
    const [
      addressToPool,
      addressToPoolSubgraph,
      addressToPoolVolumes,
      addressToGauge,
      gaugeAddressToExtraRewards,
      blacklist,
    ] = poolData;
    const blacklistedAddresses = blacklist[blockchainId] ?? new Set();
    const llamaPrice = await getLlamaPrices(
      blockchainId,
      Object.values(addressToPool)
    );

    let factoryAprData;
    if (['optimism', 'celo', 'kava', 'base'].includes(blockchainId)) {
      factoryAprData = (
        await utils.getData(
          `https://api.curve.finance/api/getFactoGauges/${blockchainId}`
        )
      ).data.gauges;
    }

    const stETHPools = [
      '0xDC24316b9AE028F1497c275EB9192a3Ea0f67022',
      '0x6eB2dc694eB516B16Dc9FBc678C60052BbdD7d80',
    ];
    for (const [address, pool] of Object.entries(addressToPool)) {
      if (blacklistedAddresses.has(address.toLowerCase())) continue;
      const subgraph = addressToPoolSubgraph[address];
      const gauge = addressToGauge[blockchainId][pool.gaugeAddress];
      // one gauge can have multiple (different) extra rewards
      const extraRewards = gaugeAddressToExtraRewards
        ? gaugeAddressToExtraRewards[pool.gaugeAddress]
        : null;

      const apyBase = subgraph
        ? parseFloat(subgraph.latestDailyApy)
        : blockchainId === 'celo'
        ? celoApy.find((i) => i.poolAddress === address)?.apy
        : blockchainId === 'base'
        ? baseApy.find((i) => i.poolAddress === address)?.apy
        : 0;

      const aprCrv = gauge?.is_killed
        ? 0
        : pool?.gaugeCrvApy?.length > 0
        ? pool?.gaugeCrvApy[0]
        : 0;
      // const aprCrv =
      //   (blockchainId === 'optimism' && pool?.gaugeCrvApy?.length > 0) ||
      //   [
      //     '0xa1F8A6807c402E4A15ef4EBa36528A3FED24E577',
      //     '0x960ea3e3C7FB317332d990873d354E18d7645590',
      //     '0x7f90122BF0700F9E7e1F688fe926940E8839F353',
      //     '0x326290A1B0004eeE78fa6ED4F1d8f4b2523ab669',
      //     '0x6a6283aB6e31C2AeC3fA08697A8F806b740660b2',
      //     '0x13B876C26Ad6d21cb87AE459EaF6d7A1b788A113',
      //     '0x66E335622ad7a6C9c72c98dbfCCE684996a20Ef9',
      //     '0x3e3C6c7db23cdDEF80B694679aaF1bCd9517D0Ae',
      //     '0xFc1e8bf3E81383Ef07Be24c3FD146745719DE48D',
      //     '0x84C333e94AEA4a51a21F6cf0C7F528C50Dc7592C',
      //     '0xB755B949C126C04e0348DD881a5cF55d424742B2',
      //     '0xa138341185a9D0429B0021A11FB717B225e13e1F',
      //     '0x9848482da3Ee3076165ce6497eDA906E66bB85C5',
      //   ].includes(address)
      //     ? pool?.gaugeCrvApy[0]
      //     : gauge && subgraph
      //     ? getPoolAPR(pool, subgraph, gauge, priceCrv, underlyingPrices)
      //     : 0;
      let aprExtra = extraRewards
        ? extraRewards.map((reward) => reward.apy).reduce((a, b) => a + b)
        : stETHPools.includes(address) ||
          address === '0xFF6DD348e6eecEa2d81D4194b60c5157CD9e64f4' || // pool on moonbeam
          address === '0xe9123CBC5d1EA65301D417193c40A72Ac8D53501' || // lvusd
          address === '0x056C6C5e684CeC248635eD86033378Cc444459B0' || // eur pool gnosis
          pool.gaugeRewards?.length
        ? pool.gaugeRewards.map((reward) => reward.apy).reduce((a, b) => a + b, 0)
        : 0;

      // tokens are listed using their contract addresses
      // https://github.com/DefiLlama/yield-server#adaptors
      const underlyingTokens = pool.coins.map((coin) => coin.address);
      const rewardTokens = extraRewards
        ? extraRewards.map((reward) => reward.tokenAddress)
        : address === '0xFF6DD348e6eecEa2d81D4194b60c5157CD9e64f4' // pool on moonbeam
        ? ['0xacc15dc74880c9944775448304b263d191c6077f'] // wglmr
        : address === '0xe9123CBC5d1EA65301D417193c40A72Ac8D53501'
        ? ['0x73C69d24ad28e2d43D03CBf35F79fE26EBDE1011']
        : address === '0x056C6C5e684CeC248635eD86033378Cc444459B0'
        ? ['0x6810e776880c02933d47db1b9fc05908e5386b96']
        : pool.gaugeRewards?.length
        ? pool.gaugeRewards
            .filter((reward) => reward.apy > 0)
            .map((reward) => reward.tokenAddress)
        : [];
      if (aprCrv) {
        rewardTokens.push(
          crv[blockchainId === 'avalanche' ? 'avax' : blockchainId] ||
            '0xD533a949740bb3306d119CC777fa900bA034cd52'
        ); // CRV
      }

      // note(!) curve api uses coingecko prices and am3CRV is wrongly priced
      // this leads to pool.usdTotal to be inflated, going to hardcode temporarly hardcode this
      // to 1usd
      // am3CRV
      const am3CRV = '0xE7a24EF0C5e95Ffb0f6684b813A78F2a3AD7D171';
      const x = pool.coins.find((c) => c.address === am3CRV && c.usdPrice > 2);

      let tvlUsd;
      // Curve's reward APRs divide by its own usdTotal; rescale them when the
      // pool is revalued because of a mispriced coin
      let rewardScale = 1;
      if (x) {
        tvlUsd = pool.coins
          .map((c) =>
            c.address === am3CRV
              ? (c.poolBalance / `1e${c.decimals}`) * 1
              : (c.poolBalance / `1e${c.decimals}`) * c.usdPrice
          )
          .reduce((a, b) => a + b, 0);
      } else {
        const underlying = getUnderlyingTvlUsd(pool, llamaPrice);
        const repricedTvlUsd = underlying
          ? undefined
          : getRepricedTvlUsd(pool, llamaPrice);
        tvlUsd = underlying?.tvlUsd ?? repricedTvlUsd ?? pool.usdTotal;
        const repriced = underlying
          ? underlying.repriced
          : repricedTvlUsd !== undefined;
        if (repriced && pool.usdTotal > 0) {
          rewardScale = pool.usdTotal / tvlUsd;
        }
      }

      if (tvlUsd < 1) {
        continue;
      }

      const overrideData = OVERRIDE_DATA?.[blockchainId]?.[address];
      const symbol =
        sanitizeText(overrideData?.symbol) ||
        pool.coins.map((coin) => sanitizeText(coin.symbol)).join('-');
      const url =
        overrideData?.url || `https://curve.finance/#/${blockchainId}/pools`;

      const yieldPool = {
        pool: address + '-' + blockchainId,
        chain: utils.formatChain(blockchainId),
        project: 'curve-dex',
        symbol,
        tvlUsd,
        apyBase,
        apyReward:
          // isolated pool for which the aprCrv is wrong
          ['0xBaaa1F5DbA42C3389bDbc2c9D2dE134F5cD0Dc89'].includes(address)
            ? null
            : [
                '0x9F2fE3500B1a7E285FDc337acacE94c480e00130',
                '0x29A3d66B30Bc4AD674A4FDAF27578B64f6afbFe7',
              ].includes(address)
            ? aprExtra * rewardScale
            : (aprCrv + aprExtra) * rewardScale,
        rewardTokens: rewardTokens.flat(),
        underlyingTokens,
        url,
      }

      if (addressToPoolVolumes) {
        const normalAddress = String(address).toLowerCase();
        if (addressToPoolVolumes[normalAddress]) {
          yieldPool.volumeUsd1d = addressToPoolVolumes[normalAddress].volumeUSD
          yieldPool.volumeUsd7d = yieldPool.volumeUsd1d * 7 * Number(addressToPoolVolumes[normalAddress].latestWeeklyApyPcent) / Number(addressToPoolVolumes[normalAddress].latestDailyApyPcent);
        }
      }

      defillamaPooldata.push(yieldPool);
    }
  };

  // group Promises by blockchain and feed the llama array
  const responses = [];
  for (const [blockchainId, poolPromise] of Object.entries(
    blockchainToPoolPromise
  )) {
    responses.push(
      Promise.all([
        poolPromise,
        blockchainToPoolSubgraphPromise[blockchainId],
        blockchainToPoolsVolumesPromise[blockchainId],
        gaugePromise,
        extraRewardPromise,
        blacklistPromise,
      ]).then((poolData) => feedLlama(poolData, blockchainId))
    );
  }

  // wait for all Group promises to resolve
  try {
    await Promise.all(responses);
  } catch (error) {
    console.error(error);
  }

  // correct these pools reward Apy
  const correct = [
    '0x7f90122BF0700F9E7e1F688fe926940E8839F353-avalanche',
    '0x0f9cb53Ebe405d49A0bbdBD291A65Ff571bC83e1-ethereum',
    '0x7f90122BF0700F9E7e1F688fe926940E8839F353-xdai',
  ];
  const pools = defillamaPooldata.map((p) => ({
    ...p,
    apyReward: correct.includes(p.pool) ? null : p.apyReward,
    rewardTokens: correct.includes(p.pool) ? [] : p.rewardTokens,
  }));

  const stellarPools = await getStellarPools().catch((error) => {
    console.error('curve-dex: stellar failed', error?.message);
    return [];
  });

  return [
    ...(await addMerklRewardApy(
      pools,
      'curve',
      (p) => p.pool.split('-')[0],
      undefined,
      // apyReward here is gauge CRV inflation plus the gauge's own extra reward
      // streams, read from the Curve API. Merkl campaigns are paid outside the
      // gauge, so a campaign paying another token is extra yield on the pool.
      { addDisjointRewards: true }
    )),
    ...stellarPools,
  ];
};

module.exports = {
  protocolId: '3',
  timetravel: false,
  apy: main,
};
