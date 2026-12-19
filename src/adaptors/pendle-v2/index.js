const utils = require('../utils');
const axios = require('axios');
const ethers = require('ethers');
const sdk = require('@defillama/sdk');
const { addMerklRewardApy } = require('../merkl/merkl-additional-reward');

const UNRESOLVABLE_TOKENS = {
  '0xae8fc9288685516d2eca717056ca69303b348752': 'coingecko:universal-btc',
  '0x53176cadd446700fa6b89f840357ac586d7e33db': 'coingecko:universal-btc',
  '0x846350bb944c9f9924d4feca0f948b73e5af5a57': 'coingecko:universal-btc',
};
const resolveToken = (addr) => UNRESOLVABLE_TOKENS[addr?.toLowerCase()] || addr;

const chains = {
  1: {
    chainName: 'ethereum',
    chainSlug: 'ethereum',
    PENDLE: '0x808507121b80c02388fad14726482e061b8da827',
    ROUTERS: ['0x888888888889758F76e7103c6CbF23ABbF58F946'],
  },
  42161: {
    chainName: 'arbitrum',
    chainSlug: 'arbitrum',
    PENDLE: '0x0c880f6761f1af8d9aa9c466984b80dab9a8c9e8',
    ROUTERS: ['0x888888888889758F76e7103c6CbF23ABbF58F946'],
  },
  56: {
    chainName: 'bsc',
    chainSlug: 'bnbchain',
    PENDLE: '0xb3ed0a426155b79b898849803e3b36552f7ed507',
    ROUTERS: ['0x888888888889758F76e7103c6CbF23ABbF58F946'],
    // disabledVolume: true,
  },
  10: {
    chainName: 'optimism',
    chainSlug: 'optimism',
    PENDLE: '0xBC7B1Ff1c6989f006a1185318eD4E7b5796e66E1',
    ROUTERS: ['0x888888888889758F76e7103c6CbF23ABbF58F946'],
  },
  146: {
    chainName: 'sonic',
    chainSlug: 'sonic',
    PENDLE: '0xf1ef7d2d4c0c881cd634481e0586ed5d2871a74b',
    ROUTERS: ['0x888888888889758F76e7103c6CbF23ABbF58F946'],
  },
  8453: {
    chainName: 'base',
    chainSlug: 'base',
    PENDLE: '0xa99f6e6785da0f5d6fb42495fe424bce029eeb3e',
    ROUTERS: ['0x888888888889758F76e7103c6CbF23ABbF58F946'],
  },
  5000: {
    chainName: 'mantle',
    chainSlug: 'mantle',
    PENDLE: '0xd27b18915e7acc8fd6ac75db6766a80f8d2f5729',
    ROUTERS: ['0x888888888889758F76e7103c6CbF23ABbF58F946'],
  },
  999: {
    chainName: 'hyperliquid',
    chainSlug: 'hyperliquid',
    PENDLE: '0xD6Eb81136884713E843936843E286FD2a85A205A',
    ROUTERS: ['0x888888888889758F76e7103c6CbF23ABbF58F946'],
    disabledVolume: true,
  },
  80094: {
    chainName: 'berachain',
    chainSlug: 'berachain',
    PENDLE: '0xFf9c599D51C407A45D631c6e89cB047Efb88AeF6',
    ROUTERS: ['0x888888888889758F76e7103c6CbF23ABbF58F946'],
  },
  9745: {
    chainName: 'plasma',
    chainSlug: 'plasma',
    PENDLE: '0x17Bac5F906c9A0282aC06a59958D85796c831f24',
    ROUTERS: ['0x888888888889758F76e7103c6CbF23ABbF58F946'],
  },
  143: {
    chainName: 'monad',
    chainSlug: 'monad',
    PENDLE: '0x5E49E1f85813F2B65858860A3FA231b4186f2e0E',
    ROUTERS: ['0x888888888889758F76e7103c6CbF23ABbF58F946'],
  },
  196: {
    chainName: 'xlayer',
    chainSlug: 'xlayer',
    PENDLE: '0x5E49E1f85813F2B65858860A3FA231b4186f2e0E',
    ROUTERS: ['0x888888888889758F76e7103c6CbF23ABbF58F946'],
  },
  4663: {
    chainName: 'robinhood',
    chainSlug: 'robinhood',
    PENDLE: '0x5E49E1f85813F2B65858860A3FA231b4186f2e0E',
    ROUTERS: ['0x888888888889758F76e7103c6CbF23ABbF58F946'],
  },
};

function splitId(id) {
  const [chainId, address] = id.split('-');
  return { chainId, address };
}

function expiryToText(dateIso) {
  return new Date(dateIso)
    .toLocaleDateString('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    })
    .replace(/ /g, '')
    .toUpperCase();
}

// canonical UTC ISO 8601; omitted rather than failing the run if an expiry is ever missing or unparseable
function expiryToIso(dateIso) {
  const date = new Date(dateIso ?? NaN);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

const ROUTER_EVENTS = {
  // on these events, router will do a swap (zap in or zap out)
  // so, swap volume = add/remove volume / 2
  AddLiquiditySingleToken: 'event AddLiquiditySingleToken(address indexed caller, address indexed market, address indexed token, address receiver, uint256 netTokenAmount, uint256 netLpOut, uint256 netSyInterm)',
  RemoveLiquiditySingleToken: 'event RemoveLiquiditySingleToken(address indexed caller, address indexed market, address indexed token, address receiver, uint256 netLpToRemove, uint256 netTokenAmount, uint256 netSyInterm)',

  // swap volumes
  SwapPtAndToken: 'event SwapPtAndToken(address indexed caller, address indexed market, address indexed token, address receiver, int256 netPtToAccount, int256 netTokenAmount, uint256 netSyInterm)',
  SwapYtAndToken: 'event SwapYtAndToken(address indexed caller, address indexed market, address indexed token, address receiver, int256 netYtToAccount, int256 netTokenAmount, uint256 netSyInterm)',
}

const CHAIN_TIP_SAFETY_BLOCKS = 20;

async function fetchPoolsVolumes(chain, pools, routers) {
  const timestamp = Math.floor(new Date().getTime() / 1000);
  const currentBlocks = await sdk.blocks.getBlocks(timestamp, [chain])
  const last1DaysBlocks = await sdk.blocks.getBlocks(timestamp - 24 * 60 * 60, [chain])
  const last7DaysBlocks = await sdk.blocks.getBlocks(timestamp - 7 * 24 * 60 * 60, [chain])

  const toBlock = currentBlocks.chainBlocks[chain] - CHAIN_TIP_SAFETY_BLOCKS;
  const last1DaysBlock = last1DaysBlocks.chainBlocks[chain];
  const last7DaysBlock = last7DaysBlocks.chainBlocks[chain];
  
  const markets = {}
  for (const pool of pools) {
    const marketAddress = utils.formatAddress(pool.address)
    const tokenAddress = utils.formatAddress(pool.underlyingAsset.split('-')[1])
    markets[utils.formatAddress(pool.address)] = {
      market: marketAddress,
      token: tokenAddress,

      // will fill at step get swap volumes
      volumeUsd1d: 0,
      volumeUsd7d: 0,
    }
  }
  
  let routerLogs = [];
  for (const eventAbi of Object.values(ROUTER_EVENTS)) {
    const logs = await sdk.getEventLogs({
      chain: chain,
      targets: routers,
      eventAbi,
      flatten: true,
      fromBlock: last7DaysBlock,
      toBlock,
      entireLog: true,
    });
    routerLogs = routerLogs.concat(logs);
  }

  const iface = new ethers.utils.Interface(Object.values(ROUTER_EVENTS))
  const events = routerLogs.map(log => {
    const event = iface.parseLog({
      topics: log.topics,
      data: log.data,
    });

    const market = utils.formatAddress(event.args.market);
    if (!markets[market]) return null;

    let netTokenAmount = Math.abs(Number(event.args.netTokenAmount));
    if (event.name === 'AddLiquiditySingleToken' || event.name === 'RemoveLiquiditySingleToken') {
      netTokenAmount = netTokenAmount / 2;
    }

    return {
      tx: log.transactionHash, // for debug purpose
      address: utils.formatAddress(log.address),
      blockNumber: Number(log.blockNumber),
      market,
      token: utils.formatAddress(event.args.token),
      tokenAmount: netTokenAmount,
    }
  }).filter(Boolean)

  const tokens = {}
  for (const event of events) {
    tokens[event.token] = {
      price: 0,
      decimals: 0,
    }
  }

  // fill token decimals
  const decimals = await sdk.api2.abi.multiCall({
    chain: chain,
    abi: 'uint8:decimals',
    calls: Object.keys(tokens),
    permitFailure: true,
  });
  for (let i = 0; i < Object.keys(tokens).length; i++) {
    tokens[Object.keys(tokens)[i]].decimals = decimals[i] ? Number(decimals[i]) : 18;
  }

  // get token price from llama coins api
  const coinLists = Object.keys(tokens).map(token => `${chain}:${token}`);
  const coinPrices = (await utils.getPriceApiData(`/prices/current/${coinLists.toString()}`)).coins;
  for (const [coinId, coinPrice] of Object.entries(coinPrices)) {
    tokens[utils.formatAddress(coinId.split(':')[1])].price = Number(coinPrice.price);
  }

  for (const event of events) {
    if (!tokens[event.token]) {
      console.warn(`Token not found for event.token: ${event.token}`);
      continue;
    }
    if (!markets[event.market]) {
      console.warn(`Market not found for event.market: ${event.market}`);
      continue;
    }
    const volumeUsd = event.tokenAmount * tokens[event.token].price / 10**tokens[event.token].decimals;

    if (event.blockNumber >= last1DaysBlock) {
      markets[event.market].volumeUsd1d += volumeUsd;
    }
    markets[event.market].volumeUsd7d += volumeUsd;
  }

  return pools.map(pool => {
    const market = markets[utils.formatAddress(pool.address)] || { volumeUsd1d: 0, volumeUsd7d: 0 };
    return {
      ...pool,
      volumeUsd1d: market.volumeUsd1d,
      volumeUsd7d: market.volumeUsd7d,
    }
  })
}

// A breakdown asset is `<chainId>-<address>` and is not always on the market's
// own chain: ethereum superUSDC/superWETH are paid in base sUP, bsc/monad/xlayer
// USDat in ethereum USDC. A rewardTokens entry is read on the pool's own chain,
// so a cross-chain asset needs a chain agnostic id instead of its address.
const CROSS_CHAIN_REWARD_TOKENS = {
  '1-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': 'coingecko:usd-coin',
};

// A campaign APR computed on a few hundred dollars of TVL can read in the
// thousands of percent (monad earnAUSD WMON: ~2600%), so a stream above this is
// dropped like a non-tradable one.
const MAX_INCENTIVE_APY = 1;

const incentivePriceKey = (asset) => {
  const { chainId, address } = splitId(asset);
  const chainName = chains[chainId]?.chainName;
  return chainName && `${chainName}:${address}`.toLowerCase();
};

const incentiveRewardToken = (chainId, asset) => {
  const { chainId: assetChainId, address } = splitId(asset);
  return assetChainId === String(chainId)
    ? address.toLowerCase()
    : CROSS_CHAIN_REWARD_TOKENS[`${assetChainId}-${address.toLowerCase()}`];
};

// Pendle folds the LP's share of every non-PENDLE incentive stream into
// `aggregatedApy` as `lpRewardApy` (today EXTERNAL_REWARD and PORTAL_INCENTIVE
// on active markets, other labels such as PLASMA_INCENTIVE elsewhere).
// /markets/active does not carry it and the per-market endpoints are one call
// per market, so read every active market at once here.
async function fetchLpIncentives() {
  const { markets } = (
    await axios.get(
      'https://api-v2.pendle.finance/core/v1/markets/all?isActive=true'
    )
  ).data;

  const breakdowns = markets.map((m) => [
    `${m.chainId}-${m.address.toLowerCase()}`,
    m.lpRewardApyBreakdown ?? [],
  ]);
  const assets = [
    ...new Set(
      breakdowns.flatMap(([, breakdown]) =>
        breakdown.map((x) => incentivePriceKey(x.asset)).filter(Boolean)
      )
    ),
  ];
  const prices = await utils.getPriceApiCoins(assets);
  // getPriceApiCoins logs and returns what it got, but an empty answer here is
  // an outage rather than a verdict: every stream would read as non-tradable
  // and every incentivised market would silently lose its apyReward.
  if (assets.length && !Object.keys(prices).length) {
    throw new Error('pendle-v2: no price for any lp incentive reward asset');
  }

  return Object.fromEntries(
    breakdowns.map(([key, breakdown]) => {
      const [chainId] = key.split('-');
      // README: apyReward must not include non-tradable incentives. A stream is
      // only counted when its asset has a price on its own chain (base sUP, the
      // Superform staking receipt, has none: no pool, no listing) and can be
      // named on the pool's chain. An uncounted stream is campaign money, not
      // organic yield, so it leaves apyBase without entering apyReward.
      const counted = breakdown.filter((x) => {
        const tradable = prices[incentivePriceKey(x.asset)]?.price > 0;
        const token = incentiveRewardToken(chainId, x.asset);
        const sane = x.absoluteApy <= MAX_INCENTIVE_APY;
        if (!tradable || !token || !sane) {
          console.warn(
            `pendle-v2: dropping ${(x.absoluteApy * 100).toFixed(4)}pp of ${
              x.source
            } on ${key} paid in ${x.asset}, ${
              !tradable
                ? 'not tradable'
                : !token
                ? 'no identifier on the pool chain'
                : `above the ${MAX_INCENTIVE_APY * 100}% sanity cap`
            }`
          );
        }
        return tradable && token && sane;
      });

      return [
        key,
        {
          // the whole breakdown is inside aggregatedApy and must leave apyBase
          apy: breakdown.reduce((acc, x) => acc + x.absoluteApy, 0) * 100,
          rewardApy: counted.reduce((acc, x) => acc + x.absoluteApy, 0) * 100,
          tokens: [
            ...new Set(
              counted.map((x) => incentiveRewardToken(chainId, x.asset))
            ),
          ],
        },
      ];
    })
  );
}

async function poolApys(chainId, pools, lpIncentives) {
  // support swap volumes on pool
  const poolWithVolumes = chains[chainId].disabledVolume
    ? pools
    : await fetchPoolsVolumes(chains[chainId].chainName, pools, chains[chainId].ROUTERS).catch((e) => {
        console.warn(`pendle-v2: skipping volumes on ${chains[chainId].chainName}: ${sdk.util.formError(e)}`);
        return pools;
      });

  return poolWithVolumes.map((p) => {
    const incentives = lpIncentives[`${chainId}-${p.address.toLowerCase()}`];
    if (!incentives) {
      console.warn(
        `pendle-v2: no incentive breakdown for ${chains[chainId].chainName} ${p.address}, its apyBase may still include incentives`
      );
    }
    const incentiveApy = incentives?.apy ?? 0;
    const pendleApy = p.details.pendleApy * 100;
    const apyReward = pendleApy + (incentives?.rewardApy ?? 0);
    return {
      pool: p.address,
      chain: utils.formatChain(chains[chainId].chainName),
      project: 'pendle-v2',
      symbol: p.name,
      tvlUsd: p.details.liquidity,
      apyBase:
        (p.details.aggregatedApy - p.details.pendleApy) * 100 - incentiveApy,
      ...(apyReward > 0 && {
        apyReward,
        rewardTokens: [
          ...(pendleApy > 0 ? [chains[chainId].PENDLE] : []),
          ...(incentives?.tokens ?? []).filter(
            (t) => t.toLowerCase() !== chains[chainId].PENDLE.toLowerCase()
          ),
        ],
      }),
      underlyingTokens: [splitId(p.pt).address, splitId(p.sy).address].map(resolveToken),
      searchTokenOverride: resolveToken(splitId(p.underlyingAsset).address),
      volumeUsd1d: typeof p.volumeUsd1d === 'number' ? p.volumeUsd1d : 0,
      volumeUsd7d: typeof p.volumeUsd7d === 'number' ? p.volumeUsd7d : 0,
      poolMeta: `For LP | Maturity ${expiryToText(p.expiry)}`,
      maturity: expiryToIso(p.expiry),
      url: `https://app.pendle.finance/trade/pools/${p.address}/zap/in?chain=${chains[chainId].chainSlug}`,
    };
  });
}

function ptApys(chainId, pools) {
  return pools.map((p) => ({
    pool: splitId(p.pt).address,
    chain: utils.formatChain(chains[chainId].chainName),
    project: 'pendle-v2',
    symbol: p.name,
    tvlUsd: p.details.liquidity,
    apyBase: p.details.impliedApy * 100,
    underlyingTokens: [splitId(p.underlyingAsset).address].map(resolveToken),
    poolMeta: `For buying PT-${p.name}-${expiryToText(p.expiry)}`,
    maturity: expiryToIso(p.expiry),
    // impliedApy is the rate locked in by buying PT and holding to maturity
    isFixedRate: true,
    url: `https://app.pendle.finance/trade/markets/${p.address}/swap?view=pt&chain=${chains[chainId].chainSlug}&py=output`,
  }));
}

async function apy() {
  const date = new Date();
  const poolsFiltered = [];
  const lpIncentives = await fetchLpIncentives();

  await Promise.all(
    Object.keys(chains).map(async (chainId) => {
      const pools = (
        await axios.get(
          `https://api-v2.pendle.finance/core/v1/${chainId}/markets/active`
        )
      ).data.markets;
      const poolApysList = await poolApys(chainId, pools, lpIncentives)
      const ptApysList = ptApys(chainId, pools)

      const yieldPools = [poolApysList, ptApysList]
        .flat()
        .sort((a, b) => b.tvlUsd - a.tvlUsd);

      const unique = new Set();
      for (const p of yieldPools) {
        if (unique.has(p.pool)) continue;
        poolsFiltered.push(p);
        unique.add(p.pool);
      }
    })
  );

  return addMerklRewardApy(poolsFiltered, 'pendle');
}

module.exports = {
  protocolId: '382',
  timetravel: false,
  apy,
};
