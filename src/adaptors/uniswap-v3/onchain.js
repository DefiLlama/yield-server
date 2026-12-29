const axios = require('axios');
const sdk = require('@defillama/sdk');
const utils = require('../utils');
const { getUniqueAddresses } = require('@defillama/sdk/build/generalUtil');
const BigNumber = require('bignumber.js');

const FEE_TIERS = [100, 500, 3000, 10000];
const MAX_PRICE_DIVERGENCE = 2;

// Robinhood's own list of its stock tokens (the data behind docs.robinhood.com/chain/contracts).
const ROBINHOOD_API = 'https://api.robinhood.com/rhj';
const ROBINHOOD_CHAIN_ID = 4663;

const getRobinhoodStockPairs = async (quoteTokens) => {
  const data = await utils.getData(`${ROBINHOOD_API}/assets`);
  const stocks = getUniqueAddresses(
    data.assets
      .filter((asset) => asset.status === 'ASSET_STATUS_ACTIVE')
      .flatMap((asset) => asset.deployments || [])
      .filter((d) => d.chainId === ROBINHOOD_CHAIN_ID && d.contractAddress)
      .map((d) => d.contractAddress.toLowerCase())
  );
  return stocks.flatMap((stock) =>
    quoteTokens.flatMap((quote) => FEE_TIERS.map((fee) => [stock, quote, fee]))
  );
};

// the stock price can be per share. use the token bid and ask directly so
// a price that already includes the share multiplier is never scaled twice.
const applyRobinhoodTokenPrices = async (prices) => {
  const data = await axios
    .get(`${ROBINHOOD_API}/prices`, { signal: AbortSignal.timeout(5000) })
    .then((res) => res.data)
    .catch(() => null);
  if (!Array.isArray(data?.quotes)) return;
  const now = Date.now();
  for (const quote of data.quotes) {
    if (
      !Array.isArray(quote?.deployments) ||
      typeof quote.generatedAt !== 'string' ||
      typeof quote.tokenBid !== 'string' ||
      typeof quote.tokenAsk !== 'string' ||
      typeof quote.bid !== 'string'
    )
      continue;
    const age = now - Date.parse(quote.generatedAt);
    const bid = Number(quote.tokenBid);
    const ask = Number(quote.tokenAsk);
    if (
      quote.currency !== 'USD' ||
      quote.isTradingHalt ||
      !(age >= 0 && age <= 5 * 60 * 1000) ||
      !(Number(quote.bid) > 0) ||
      bid === Number(quote.bid) ||
      !(bid > 0 && ask >= bid && Number.isFinite(ask))
    )
      continue;

    for (const d of quote.deployments) {
      if (
        d?.chainId !== ROBINHOOD_CHAIN_ID ||
        typeof d.contractAddress !== 'string'
      )
        continue;
      const address = d.contractAddress.toLowerCase();
      if (prices[address]) prices[address] = (bid + ask) / 2;
    }
  }
};

const chains = {
  bob: {
    factory: '0xcb2436774C3e191c85056d248EF4260ce5f27A9D',
    fromBlock: 5188280,
    ui: 'oku',
  },
  monad: {
    factory: '0x204faca1764b154221e35c0d20abb3c525710498',
    fromBlock: 29255827,
    ui: 'uniswap',
  },
  // Robinhood Chain has 450k+ pools, nearly all launchpad token/WETH, so the PoolCreated scan used for
  // the other chains does not finish. Pools are looked up with getPool instead: each of Robinhood's
  // stock tokens against WETH and USDG at every fee tier, and the Swap logs of all pools are read in
  // one batched call.
  robinhood: {
    factory: '0x1f7d7550B1b028f7571E69A784071F0205FD2EfA',
    getPairs: () =>
      getRobinhoodStockPairs([
        '0x0bd7d308f8e1639fab988df18a8011f41eacad73', // WETH
        '0x5fc5360d0400a0fd4f2af552add042d716f1d168', // USDG
      ]),
    batchSwapLogs: true,
    ui: 'uniswap-explore',
  },
  xlayer: {
    factory: '0x4b2ab38dbf28d31d467aa8993f6c2585981d6804',
    fromBlock: 46459964,
    ui: 'uniswap-explore',
  },
};

const POOL_URLS = {
  oku: (chain, p) => `https://oku.trade/app/${chain}/liquidity/${p.address}`,
  uniswap: (chain, p) =>
    `https://app.uniswap.org/#/add/${p.token0}/${p.token1}/${p.fee}?chain=${chain}`,
  'uniswap-explore': (chain, p) =>
    `https://app.uniswap.org/explore/pools/${chain}/${p.address}`,
};

const EVENTS = {
  PoolCreated: 'event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)',
  Swap: 'event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)',
};

const CONCURRENT_POOL_SCANS = 5;

const sumSwapUsd = (swapLogs, pool, tokenDecimals, prices) => {
  const toUsd = (amount, token) =>
    BigNumber(amount)
      .times(10 ** (18 - tokenDecimals[token]))
      .times(prices.pricesByAddress[token])
      .div(1e18);

  const sumValues = (values) =>
    values.reduce((total, value) => total + value, 0n);

  const amounts0 = swapLogs
    .map((log) => BigInt(log.args.amount0))
    .filter((amount) => amount > 0n);
  const amounts1 = swapLogs
    .map((log) => BigInt(log.args.amount1))
    .filter((amount) => amount > 0n);

  const fees0 = sumValues(
    amounts0.map((amount) => (amount * pool.fee) / 1_000_000n)
  );
  const fees1 = sumValues(
    amounts1.map((amount) => (amount * pool.fee) / 1_000_000n)
  );

  return {
    feeUsd: toUsd(fees0, pool.token0)
      .times(pool.lpShare0)
      .plus(toUsd(fees1, pool.token1).times(pool.lpShare1)),
    volumeUsd: toUsd(sumValues(amounts0), pool.token0).plus(
      toUsd(sumValues(amounts1), pool.token1)
    ),
  };
};

const getPricesChunked = async (tokens, chain) => {
  const pricesByAddress = {};
  const pricesBySymbol = {};

  for (let start = 0; start < tokens.length; start += 50) {
    const prices = await utils.getPrices(tokens.slice(start, start + 50), chain);
    Object.assign(pricesByAddress, prices.pricesByAddress);
    Object.assign(pricesBySymbol, prices.pricesBySymbol);
  }

  if (chain === 'robinhood') await applyRobinhoodTokenPrices(pricesByAddress);
  return { pricesByAddress, pricesBySymbol };
};

const getPoolsFromLogs = async (chain, config, toBlock) => {
  const poolCreatedLogs = await sdk.getEventLogs({
    chain,
    target: config.factory,
    eventAbi: EVENTS.PoolCreated,
    fromBlock: config.fromBlock,
    toBlock,
  });

  return poolCreatedLogs.map((log) => ({
    token0: log.args.token0.toLowerCase(),
    token1: log.args.token1.toLowerCase(),
    address: log.args.pool.toLowerCase(),
    fee: BigInt(log.args.fee),
  }));
};

const getPoolsFromPairs = async (chain, config) => {
  const pairs = await config.getPairs();
  const { output } = await sdk.api.abi.multiCall({
    abi: 'function getPool(address, address, uint24) view returns (address)',
    calls: pairs.map(([tokenA, tokenB, fee]) => ({
      target: config.factory,
      params: [tokenA, tokenB, fee],
    })),
    chain,
    permitFailure: true,
  });

  return output.flatMap(({ output: pool }, i) => {
    if (!pool || BigInt(pool) === 0n) return [];
    const [tokenA, tokenB, fee] = pairs[i];
    const [token0, token1] =
      tokenA < tokenB ? [tokenA, tokenB] : [tokenB, tokenA];
    return [{ token0, token1, address: pool.toLowerCase(), fee: BigInt(fee) }];
  });
};

const getPools = async (chain) => {
  const config = chains[chain];

  const currentBlock = await sdk.api.util.getLatestBlock(chain);

  const discoveredPools = config.getPairs
    ? await getPoolsFromPairs(chain, config)
    : await getPoolsFromLogs(chain, config, currentBlock.number);

  const seenPools = new Set();
  const pools = discoveredPools.filter(
    (p) => !seenPools.has(p.address) && seenPools.add(p.address)
  );

  const tokens = getUniqueAddresses(
    pools.map((p) => p.token0).concat(pools.map((p) => p.token1))
  );
  const prices = await getPricesChunked(tokens, chain);

  const tokenDecimals = Object.fromEntries(
    (
      await sdk.api.abi.multiCall({
        abi: 'erc20:decimals',
        calls: tokens.map((t) => ({
          target: t,
          params: [],
        })),
        chain,
        permitFailure: true,
      })
    ).output.map((o) => [o.input.target, Number(o.output)])
  );

  const tokenSymbols = Object.fromEntries(
    (
      await sdk.api.abi.multiCall({
        abi: 'erc20:symbol',
        calls: tokens.map((t) => ({
          target: t,
          params: [],
        })),
        chain,
        permitFailure: true,
      })
    ).output.map((o) => [o.input.target, o.output])
  );

  const token0Balances = await sdk.api.abi.multiCall({
    abi: 'erc20:balanceOf',
    calls: pools.map((p) => ({
      target: p.token0,
      params: [p.address],
    })),
    chain,
    permitFailure: true,
  });
  const token1Balances = await sdk.api.abi.multiCall({
    abi: 'erc20:balanceOf',
    calls: pools.map((p) => ({
      target: p.token1,
      params: [p.address],
    })),
    chain,
    permitFailure: true,
  });

  pools.forEach((p, i) => {
    pools[i].balance0 = BigNumber(token0Balances.output[i].output);
    pools[i].balance1 = BigNumber(token1Balances.output[i].output);
  });

  const pricedPools = [];
  for (const pool of pools) {
    if (
      !prices.pricesByAddress[pool.token0] ||
      !prices.pricesByAddress[pool.token1]
    ) {
      continue;
    }

    const tvl0 = pool.balance0
      .times(10 ** (18 - tokenDecimals[pool.token0]))
      .times(prices.pricesByAddress[pool.token0])
      .div(1e18);
    const tvl1 = pool.balance1
      .times(10 ** (18 - tokenDecimals[pool.token1]))
      .times(prices.pricesByAddress[pool.token1])
      .div(1e18);

    const tvl = tvl0.plus(tvl1);

    // skip dust pools before the expensive per-pool swap log scans
    if (!(tvl.toNumber() >= utils.MIN_TVL_USD)) {
      continue;
    }

    pricedPools.push({ ...pool, tvl });
  }

  // with the fee switch on, the pool sends 1/feeProtocol of each swap fee to the protocol, so lps
  // only earn the rest. token0's fees use the low nibble and token1's the high one; read at the
  // block the swap logs end at
  const { output: slot0s } = await sdk.api.abi.multiCall({
    abi: 'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
    calls: pricedPools.map((p) => ({ target: p.address })),
    chain,
    block: currentBlock.number,
    permitFailure: true,
  });
  const share = (n) => (n ? 1 / n : 0);
  // a pool whose fee split cannot be read is skipped rather than guessed. so is a pool whose own
  // price is far from the coins.llama.fi prices its tvl is valued at (a drained pool, or a token
  // priced wrong), with the same 2x bound as index.js and uniswap-v4
  const scoredPools = pricedPools.flatMap((p, i) => {
    const slot0 = slot0s[i].output;
    if (!slot0) return [];
    const sqrtPrice = Number(slot0.sqrtPriceX96) / 2 ** 96;
    const poolPrice =
      sqrtPrice ** 2 *
      10 ** (tokenDecimals[p.token0] - tokenDecimals[p.token1]);
    const ratio =
      poolPrice /
      (prices.pricesByAddress[p.token0] / prices.pricesByAddress[p.token1]);
    if (!(ratio <= MAX_PRICE_DIVERGENCE && ratio >= 1 / MAX_PRICE_DIVERGENCE)) {
      return [];
    }
    const feeProtocol = Number(slot0.feeProtocol);
    return [
      {
        ...p,
        lpShare0: 1 - share(feeProtocol & 0xf),
        lpShare1: 1 - share(feeProtocol >> 4),
      },
    ];
  });

  // block pace varies, so the 24h window starts at the block found by timestamp
  const [fromBlock] = await utils.getBlocksByTime(
    [currentBlock.timestamp - 24 * 3600],
    chain
  );

  const toPool = (pool, swapLogs) => {
    const totals = sumSwapUsd(swapLogs, pool, tokenDecimals, prices);
    const apr = totals.feeUsd.div(pool.tvl).times(100).times(365);

    const poolMeta = `${Number(pool.fee) / 1e4}%`;

    return {
      pool: pool.address,
      chain,
      project: 'uniswap-v3',
      poolMeta,
      symbol: [tokenSymbols[pool.token0], tokenSymbols[pool.token1]].join('-'),
      tvlUsd: pool.tvl.toNumber(),
      apyBase: apr.toNumber(),
      underlyingTokens: [pool.token0, pool.token1],
      url: POOL_URLS[config.ui](chain, pool),
      volumeUsd1d: totals.volumeUsd.toNumber(),
    };
  };

  let logsByPool;
  if (config.batchSwapLogs) {
    logsByPool = scoredPools.length
      ? await sdk.getEventLogs({
          chain,
          targets: scoredPools.map((p) => p.address),
          eventAbi: EVENTS.Swap,
          fromBlock,
          toBlock: currentBlock.number,
          flatten: false,
        })
      : [];
  } else {
    logsByPool = new Array(scoredPools.length);
    let next = 0;
    const runScanWorker = async () => {
      while (next < scoredPools.length) {
        const i = next++;
        logsByPool[i] = await sdk.getEventLogs({
          chain,
          target: scoredPools[i].address,
          eventAbi: EVENTS.Swap,
          fromBlock,
          toBlock: currentBlock.number,
        });
      }
    };
    await Promise.all(
      Array.from({ length: CONCURRENT_POOL_SCANS }, runScanWorker)
    );
  }

  return scoredPools.map((pool, i) => toPool(pool, logsByPool[i]));
};

// the chains are independent, and one failing (RPC, token list) must not drop the others or the
// subgraph pools
const getOnchainPools = async () => {
  const chainNames = Object.keys(chains);
  const results = await Promise.allSettled(chainNames.map(getPools));
  return results.flatMap((r, i) => {
    if (r.status === 'fulfilled') return r.value;
    console.log(`uniswap-v3 onchain ${chainNames[i]}:`, r.reason?.message);
    return [];
  });
};

module.exports = getOnchainPools;
