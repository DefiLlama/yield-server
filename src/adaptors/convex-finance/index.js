const sdk = require('@defillama/sdk');

const utils = require('../utils');
const abi = require('./abi.json');
const baseRewardPoolAbi = require('./baseRewardPoolAbi.json');
const virtualBalanceRewardPoolAbi = require('./virtualBalanceRewardPoolAbi.json');
const { getCvxCrvAprData } = require('./data/cvxcrv-apr');
const { getTokensPrices } = require('./data/token-prices');

const crvAddress = '0xD533a949740bb3306d119CC777fa900bA034cd52';
const cvxAddress = '0x4e3FBD56CD56c3e72c1403e103b45Db9da5B9D2B';
const crvUsdAddress = '0xf939e0a03fb07f59a73314e73794be0e57ac1b4e';
const convexBoosterAddress = '0xF403C135812408BFbE8713b5A23a04b3D48AAE31';

const cliffSize = 100000; // * 1e18; //new cliff every 100,000 tokens
const cliffCount = 1000; // 1,000 cliffs
const maxSupply = 100000000; // * 1e18; //100 mil max supply
const projectedAprTvlThr = 1e6;
// max harvest lag (2x the 7d BaseRewardPool duration) for which we keep projecting a finished main reward
const projectedAprMaxLag = 14 * 86400 * 1000;
const maxBaseApyPct = 10000;
const sanitizeBaseApy = (value) => {
  if (value === null || value === undefined || value === '') return undefined;
  const number = Number(value);
  if (!Number.isFinite(number) || number > maxBaseApyPct) return undefined;
  return number;
};

const main = async () => {
  const extraRewardsPrices = {};
  const [
    { apys: curveApys },
    { data: gauges },
    { lendingVaults },
  ] = await Promise.all([
    utils.getData('https://curve.convexfinance.com/api/curve-apys'),
    utils.getData('https://api.curve.finance/api/getAllGauges'),
    utils.getData('https://curve.convexfinance.com/api/curve/lending-vaults'),
  ]);

  const {
    [crvAddress.toLowerCase()]: crvPrice,
    [cvxAddress.toLowerCase()]: cvxPrice,
  } = await getTokensPrices([crvAddress, cvxAddress]);

  const poolsList = (await utils.getData('https://api.curve.finance/api/getPools/all/ethereum')).data.poolData
    .filter((i) => i?.address !== undefined);

  Object.keys(gauges).forEach((key) => {
    if (gauges[key].isPool && gauges[key].swap_token === undefined) {
      delete gauges[key];
    }
  });

  const mappedGauges = Object.values(gauges).reduce((acc, gauge) => {
    if (gauge.blockchainId !== 'ethereum') return acc;

    const gaugeKey = gauge.isPool ? gauge.swap_token : gauge.lendingVaultAddress;
    if (!gaugeKey) return acc;

    acc[gaugeKey.toLowerCase()] = { ...gauge };
    return acc;
  }, {});

  const poolLength = (
    await sdk.api.abi.call({
      target: convexBoosterAddress,
      abi: abi.Booster.find(({ name }) => name === 'poolLength'),
      chain: 'ethereum',
    })
  ).output;
  const pools = (
    await sdk.api.abi.multiCall({
      requery: true,
      abi: abi.Booster.find(({ name }) => name === 'poolInfo'),
      calls: [...Array.from({ length: poolLength }).keys()].map((i) => ({
        target: convexBoosterAddress,
        params: i,
      })),
    })
  ).output.map(({ output }) => output);

  let enrichedPools = pools.map((pool) => ({
    ...pool,
    ...poolsList.find(
      ({ address, lpTokenAddress, gaugeAddress }) =>
        address.toLowerCase() === pool.lptoken.toLowerCase() ||
        pool.lptoken.toLowerCase() === (lpTokenAddress || '').toLowerCase() ||
        (gaugeAddress || '').toLowerCase() === pool.gauge.toLowerCase()
    ),
    ...lendingVaults.find(({ address }) => address.toLowerCase() === pool.lptoken.toLowerCase()),
  })).map((data) => ({
    ...data,
    isLendingVault: data.lendingVaultUrls !== undefined,
    isPool: data.lendingVaultUrls === undefined,
  })).map((data) => ({
    ...data,
    coinsAddresses: (
      data.isPool ? data.coinsAddresses : [data.assets.borrowed.address]
    ),
  }));
  // remove dupes on lptoken
  enrichedPools = enrichedPools.filter(
    (v, i, a) => a.findIndex((v2) => v2.lptoken === v.lptoken) === i
  );

  const [totalSupplyRes, decimalsRes] = await Promise.all(
    ['totalSupply', 'decimals'].map((method) =>
      sdk.api.abi.multiCall({
        calls: enrichedPools.map((pool) => ({
          target: pool.token,
          params: null,
        })),
        abi: abi.Pool.find(({ name }) => name === method),
        chain: 'ethereum',
      })
    )
  );
  const totalSupply = totalSupplyRes.output.map(({ output }) => output);
  const decimals = decimalsRes.output.map(({ output }) => output);

  const z = [
    '0x453D92C7d4263201C69aACfaf589Ed14202d83a4', // yCrv
    '0x5b6C539b224014A09B3388e51CaAA8e354c959C8', // cbETH
    '0x051d7e5609917Bd9b73f04BAc0DED8Dd46a74301', // wbtc-sBTC
    '0x9848482da3Ee3076165ce6497eDA906E66bB85C5', // eth-peth
  ];
  let withCvxTvl = enrichedPools
    .map((pool, i) => {
      const gauge = mappedGauges[pool.lptoken.toLowerCase()];
      if (!gauge && !z.includes(pool.lptoken)) return;
      const virtualPrice = z.includes(pool.lptoken)
        ? pool.virtualPrice
        : gauge.swap_data?.virtual_price / 10 ** 18;
      if (!pool.coinsAddresses) return null;
      let v2PoolUsd;
      if (pool.totalSupply == 0) {
        const usdValue = pool.coins.reduce(
          (acc, coin) =>
            acc +
            (Number(coin.poolBalance) / 10 ** coin.decimals) * coin.usdPrice,
          0
        );
        let supply = pool.coins.reduce(
          (acc, coin) => acc + Number(coin.poolBalance) / 10 ** coin.decimals,
          0
        );

        if (pool.assetTypeName === 'usd') supply = usdValue / virtualPrice;

        v2PoolUsd = (totalSupply[i] / 10 ** decimals[i] / supply) * usdValue;
      }

      return {
        ...pool,
        coinsAddresses: pool.coinsAddresses.filter(
          (address) => address !== '0x0000000000000000000000000000000000000000'
        ),
        cvxTvl: (
          pool.isLendingVault ? pool.convexPoolData.usdTotal : (
            v2PoolUsd
              ? v2PoolUsd
              : ((totalSupply[i] * virtualPrice) /
                (pool.totalSupply * virtualPrice ||
                  pool.usdTotal * 10 ** decimals[i])) *
              pool.usdTotal
          )),
        currency: 'USD',
      };
    })
    .filter(Boolean);

  // --- add cvxCRV & CVX staking pools
  const cvxCRVRewards = '0x3Fe65692bfCD0e6CF84cB1E7d24108E434A7587e';
  const cvxCRV = '0x62B9c7356A2Dc64a1969e19C23e4f579F9810Aa7';
  const cvxRewards = '0xCF50b810E57Ac33B91dCF525C6ddd9881B139332';
  const stakingTvl = await Promise.all(
    [cvxCRVRewards, cvxRewards].map(
      async (c) =>
        (
          await sdk.api.abi.call({
            target: c,
            abi: baseRewardPoolAbi.find((x) => x.name === 'totalSupply'),
            chain: 'ethereum',
          })
        ).output / 1e18
    )
  );

  const prices = (await utils.getPrices([cvxCRV, cvxAddress], 'ethereum'))
    .pricesByAddress;

  const stakingPools = [
    {
      // cvxCRV pool
      crvRewards: cvxCRVRewards,
      cvxTvl: stakingTvl[0] * prices[cvxCRV.toLowerCase()],
      lptoken: cvxCRV,
      coins: [
        {
          address: crvAddress,
          symbol: 'cvxCRV',
        },
      ],
    },
    {
      // CVX pool
      crvRewards: cvxRewards,
      cvxTvl: stakingTvl[1] * prices[cvxAddress.toLowerCase()],
      lptoken: cvxAddress,
      coins: [
        {
          address: cvxAddress,
          symbol: 'CVX',
        },
      ],
    },
  ];
  withCvxTvl = [...withCvxTvl, ...stakingPools];

  // reward rates
  const rewardRates = (
    await sdk.api.abi.multiCall({
      calls: withCvxTvl.map((pool) => ({ target: pool.crvRewards })),
      abi: baseRewardPoolAbi.find((x) => x.name === 'rewardRate'),
      chain: 'ethereum',
      requery: true,
    })
  ).output.map((o) => o.output);

  const periodFinish = (
    await sdk.api.abi.multiCall({
      calls: withCvxTvl.map((pool) => ({ target: pool.crvRewards })),
      abi: baseRewardPoolAbi.find((x) => x.name === 'periodFinish'),
      chain: 'ethereum',
      requery: true,
    })
  ).output.map((o) => o.output);

  const extraRewardsLength = (
    await sdk.api.abi.multiCall({
      calls: withCvxTvl.map((pool) => ({ target: pool.crvRewards })),
      abi: baseRewardPoolAbi.find((x) => x.name === 'extraRewardsLength'),
      chain: 'ethereum',
      requery: true,
    })
  ).output.map((o) => o.output);

  // batch-fetch extra-reward info. doing this per-pool with single sdk.api.abi.call
  // previously made 4 sequential RPC calls per extra reward across ~200 pools; any
  // one returning null from all fallback RPCs would abort the whole adapter run.
  const extraRewardCalls = [];
  withCvxTvl.forEach((pool, idx) => {
    const len = Number(extraRewardsLength[idx] || 0);
    for (let i = 0; i < len; i++) {
      extraRewardCalls.push({ poolIdx: idx, extraIdx: i, crvRewards: pool.crvRewards });
    }
  });

  const extraRewardPoolAddresses = (
    await sdk.api.abi.multiCall({
      calls: extraRewardCalls.map(({ crvRewards, extraIdx }) => ({
        target: crvRewards,
        params: extraIdx,
      })),
      abi: baseRewardPoolAbi.find((x) => x.name === 'extraRewards'),
      chain: 'ethereum',
      requery: true,
    })
  ).output.map((o) => o.output);

  const validExtras = extraRewardPoolAddresses
    .map((addr, i) => (addr ? { addr, i } : null))
    .filter(Boolean);
  const [extraPfOut, extraRrOut, extraRtOut] = await Promise.all(
    ['periodFinish', 'rewardRate', 'rewardToken'].map((method) =>
      sdk.api.abi
        .multiCall({
          calls: validExtras.map(({ addr }) => ({ target: addr })),
          abi: baseRewardPoolAbi.find((x) => x.name === method),
          chain: 'ethereum',
          requery: true,
        })
        .then((r) => r.output.map((o) => o.output))
    )
  );
  // extra rewards added through a stash are paid via a StashTokenWrapper: rewardToken() returns
  // the wrapper (same name/symbol, no price), token() returns the token actually paid out
  const uniqueRewardTokens = [...new Set(extraRtOut.filter(Boolean))];
  const stashWrapped = (
    await sdk.api.abi.multiCall({
      calls: uniqueRewardTokens.map((target) => ({ target })),
      abi: 'address:token',
      chain: 'ethereum',
      permitFailure: true,
    })
  ).output.map((o) => o.output);
  const paidToken = Object.fromEntries(
    uniqueRewardTokens.map((t, j) => [t, stashWrapped[j] || t])
  );
  const paidTokens = [...new Set(Object.values(paidToken))];
  const paidDecimals = (
    await sdk.api.abi.multiCall({
      calls: paidTokens.map((target) => ({ target })),
      abi: 'erc20:decimals',
      chain: 'ethereum',
      permitFailure: true,
    })
  ).output.map((o) => o.output);
  const extraRewardsDecimals = Object.fromEntries(
    paidTokens.map((t, j) => [t, Number(paidDecimals[j] ?? 18)])
  );
  const extraPeriodFinish = new Array(extraRewardPoolAddresses.length).fill(null);
  const extraRewardRates = new Array(extraRewardPoolAddresses.length).fill(null);
  const extraRewardTokens = new Array(extraRewardPoolAddresses.length).fill(null);
  validExtras.forEach(({ i }, j) => {
    extraPeriodFinish[i] = extraPfOut[j];
    extraRewardRates[i] = extraRrOut[j];
    extraRewardTokens[i] = extraRtOut[j] && paidToken[extraRtOut[j]];
  });

  const uniqueExtraTokens = [
    ...new Set(extraRewardTokens.filter(Boolean).map((t) => t.toLowerCase())),
  ].filter((t) => extraRewardsPrices[t] === undefined);
  if (uniqueExtraTokens.length) {
    try {
      const { pricesByAddress } = await utils.getPrices(uniqueExtraTokens, 'ethereum');
      uniqueExtraTokens.forEach((t) => {
        extraRewardsPrices[t] = pricesByAddress[t] ?? 0;
      });
    } catch {
      uniqueExtraTokens.forEach((t) => (extraRewardsPrices[t] = 0));
    }
  }

  const poolExtraRewards = {};
  extraRewardCalls.forEach(({ poolIdx }, i) => {
    const pf = extraPeriodFinish[i];
    const rate = extraRewardRates[i];
    const token = extraRewardTokens[i];
    if (pf == null || rate == null || !token) return;
    const isFinished = Date.now() > Number(pf) * 1000;
    if (isFinished) return;
    (poolExtraRewards[poolIdx] ||= []).push({
      extraRewardRate: Number(rate) / 10 ** extraRewardsDecimals[token],
      token,
    });
  });

  const cvxSupply =
    (
      await sdk.api.abi.call({
        target: cvxAddress,
        abi: baseRewardPoolAbi.find((x) => x.name === 'totalSupply'),
        chain: 'ethereum',
      })
    ).output / 1e18;

  const poolsWithApr = await Promise.all(
    withCvxTvl.map(async (pool, idx) => {
      if (pool.lptoken === cvxCRV) {
        return {
          ...pool,
          apr: (await getCvxCrvAprData()),
          crvApr: 0,
          extrApr: 0,
          extraTokens: [crvUsdAddress], // It’ll show CRV+CVX+crvUSD as rewards
        };
      }

      const isFinished = Date.now() > periodFinish[idx] * 1000;
      const isStale = Date.now() > periodFinish[idx] * 1000 + projectedAprMaxLag;
      const noRewards =
        isFinished && (pool.cvxTvl < projectedAprTvlThr || isStale);
      const rate = rewardRates[idx] / 10 ** 18;

      const extraRewards = poolExtraRewards[idx] || [];

      const extraRewardsApr = extraRewards.map((extra) => {
        const usdPerYear =
          Number(extra.extraRewardRate) *
          Number(extraRewardsPrices[extra.token.toLowerCase()]) *
          86400 *
          365 *
          100;
        const apy = usdPerYear / pool.cvxTvl;
        return apy;
      });
      // note(!) for CVX staking pool, the rate will be for cvxCRV not for curve
      // hence why we use a different price below for `crvApr` which in that
      // case is actually the cvxCRV apr for the CVX staking pool
      const crvPerUnderlying = rate;
      const crvPerYear = crvPerUnderlying * 86400 * 365;
      let cvxPerYear;

      // get current cliff
      const currentCliff = cvxSupply / cliffSize;
      // if current cliff is under the max
      if (currentCliff < cliffCount) {
        // get remaining cliffs
        let remaining = cliffCount - currentCliff;

        // multiply ratio of remaining cliffs to total cliffs against amount CRV received
        let cvxEarned = (crvPerYear * remaining) / cliffCount;

        // double check we have not gone over the max supply
        let amountTillMax = maxSupply - cvxSupply;
        if (cvxEarned > amountTillMax) {
          cvxEarned = amountTillMax;
        }
        cvxPerYear = cvxEarned;
      } else {
        cvxPerYear = 0;
      }

      const apr = (cvxPerYear * cvxPrice * 100) / pool.cvxTvl;
      const crvApr =
        pool.lptoken === cvxAddress
          ? (crvPerYear * prices[cvxCRV.toLowerCase()] * 100) / pool.cvxTvl
          : (crvPerYear * crvPrice * 100) / pool.cvxTvl;
      const extrApr = extraRewardsApr.reduce((acc, val) => acc + val, 0) || 0;
      // we set 'CVX vAPR' and 'CRV vAPR' to 0 once isFinished, except for pools with cvxTvl >= THR
      // that are less than projectedAprMaxLag past periodFinish. rewards there often just wait on a
      // harvest call, so we keep the projected apr (last rewardRate) instead of dropping to 0.
      // past that lag the last rewardRate is stale, not pending a harvest.
      return {
        ...pool,
        apr: noRewards ? 0 : apr,
        crvApr: noRewards ? 0 : crvApr,
        extrApr,
        extraTokens: extraRewards.map(({ token }) => token),
      };
    })
  );

  const res = poolsWithApr
    .map((pool) => {
      let poolObj = poolsList.filter(
        (p) => p.address?.toLowerCase() === pool.address?.toLowerCase()
      );
      // for some pools (i saw it with ~5) poolsList has
      // duplicated objects with exact same address but different id's.
      // in that case, we remove the one with factory in the id string
      poolObj =
        poolObj?.length > 1
          ? poolObj.find((p) => !p.id.includes('factory'))
          : poolObj[0];

      const poolId = pool.isLendingVault ? pool.id : poolObj?.id;
      // curve-apys keys pools as `ethereum-<pool address>` since 2026-11-08; keep the old id key as a fallback
      const baseApy = sanitizeBaseApy(
        curveApys[`ethereum-${pool.address?.toLowerCase()}`]?.baseApy ??
          (poolId ? curveApys[poolId]?.baseApy : undefined)
      );

      return {
        pool: pool.lptoken,
        chain: utils.formatChain('ethereum'),
        project: 'convex-finance',
        symbol: ( // Symbol of the supplied token
          pool.isLendingVault ?
            pool.assets.borrowed.symbol :
            pool.coins.map((coin) => coin.symbol).join('-')
        ),
        poolMeta: ( // Displayed in parens next to `symbol`
          pool.isLendingVault ?
            `Curve Lend – ${pool.assets.collateral.symbol} collateral` :
            undefined
        ),
        tvlUsd: (
          pool.isLendingVault ?
            pool.convexPoolData.usdTotal :
            pool.cvxTvl
        ),
        apyBase: [cvxAddress, cvxCRV].includes(pool.lptoken) ? null : baseApy,
        apyReward:
          // for CVX staking only need crvApr (which is actually cvxCRV reward)
          pool.lptoken === cvxAddress
            ? pool.crvApr
            : pool.lptoken === '0xfffAE954601cFF1195a8E20342db7EE66d56436B'
              ? null
              : pool.crvApr + pool.apr + pool.extrApr,
        underlyingTokens: (
          pool.isLendingVault ?
            [pool.assets.borrowed.address] :
            pool.coins.map(({ address }) => address)
        ),
        rewardTokens:
          pool.lptoken === cvxAddress
            ? [cvxCRV]
            : [
              '0xd533a949740bb3306d119cc777fa900ba034cd52', // crv
              '0x4e3fbd56cd56c3e72c1403e103b45db9da5b9d2b', // cvx
              ...pool.extraTokens,
            ],
      };
    })
    .filter((pool) => !pool.symbol.toLowerCase().includes('ust'));

  return res.filter((p) => utils.keepFinite(p));
};

module.exports = {
  protocolId: '319',
  timetravel: false,
  apy: main,
  url: 'https://curve.convexfinance.com/stake',
  sanitizeBaseApy,
};
