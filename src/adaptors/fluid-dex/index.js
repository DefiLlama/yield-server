const axios = require('axios');
const sdk = require('@defillama/sdk');
const utils = require('../utils');
const ethers = require('ethers');
const abis = require('./abi.json');
const { addMerklRewardApy } = require('../merkl/merkl-additional-reward');

const PROJECT = 'fluid-dex';

const DexReservesResolvers = {
  ethereum: '0xC93876C0EEd99645DD53937b25433e311881A27C',
  arbitrum: '0x666A400b8cDA0Dc9b59D61706B0F982dDdAF2d98',
  polygon: '0x18DeDd1cF3Af3537D4e726D2Aa81004D65DA8581',
  base: '0x41E6055a282F8b7Abdb8D22Bcd85c2A0eE22e38A',
}

const DexResolver = '0x11D80CfF056Cef4F9E6d23da8672fE9873e5cC07';
const getDexConfigsAbi = 'function getDexConfigs(address dex) view returns (bool isSmartCollateralEnabled, bool isSmartDebtEnabled, uint256 fee, uint256 revenueCut)';
const getDexPexAbi = 'function getDexPricesAndExchangePrices(address dex) returns (uint256 lastStoredPrice, uint256 centerPrice, uint256 upperRange, uint256 lowerRange, uint256 geometricMean, uint256 supplyToken0ExchangePrice, uint256 borrowToken0ExchangePrice, uint256 supplyToken1ExchangePrice, uint256 borrowToken1ExchangePrice)';

const imaginaryRoot = (r) =>
  Math.sqrt(Number(r.token0ImaginaryReserves) * Number(r.token1ImaginaryReserves));

const EventSwap = 'event Swap(bool swap0to1, uint256 amountIn, uint256 amountOut, address to)';

function formatAddress(address) {
  return address.toLowerCase();
}

function getTokenInfo(chain, address, symbol, decimals) {
  if (address === '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE') {
    return {
      address: '0x0000000000000000000000000000000000000000',
      symbol: chain === 'polygon' ? 'POL' : 'ETH',
      decimals: 18,
    }
  } else {
    return {
      address: formatAddress(address),
      symbol: symbol,
      decimals: Number(decimals),
    }
  }
}

function getPoolLink(chain, poolIndex) {
  let chainId = 1
  if (chain === 'arbitrum') chainId = 42161;
  if (chain === 'polygon') chainId = 137;
  if (chain === 'base') chainId = 8453;

  return `https://fluid.io/${chainId}/stats/dex?id=${poolIndex}`;
}

const main = async (unixTimestamp) => {
  const yieldPools = []

  const timestamp = unixTimestamp ? unixTimestamp : Math.floor(new Date().getTime() / 1000);
  const currentBlocks = await sdk.blocks.getBlocks(timestamp, Object.keys(DexReservesResolvers))
  const last1DaysBlocks = await sdk.blocks.getBlocks(timestamp - 24 * 60 * 60, Object.keys(DexReservesResolvers))
  const last7DaysBlocks = await sdk.blocks.getBlocks(timestamp - 7 * 24 * 60 * 60, Object.keys(DexReservesResolvers))

  for (const [chain, dexResolver] of Object.entries(DexReservesResolvers)) {
    const currentBlock = currentBlocks.chainBlocks[chain];
    const last1DaysBlock = last1DaysBlocks.chainBlocks[chain];
    const last7DaysBlock = last7DaysBlocks.chainBlocks[chain];

    const rawPoolReserves = (await sdk.api2.abi.call({
      chain: chain,
      target: DexReservesResolvers[chain],
      abi: abis.find(item => item.name === 'getAllPoolsReserves'),
      block: currentBlock,
    }))

    const dexes = rawPoolReserves.map((pool) => pool.pool);
    const pexAt = (block) =>
      sdk.api2.abi.multiCall({ chain, target: DexResolver, abi: getDexPexAbi, calls: dexes, block, permitFailure: true });
    const [configs, pexNow, pex1d, pex7d] = await Promise.all([
      sdk.api2.abi.multiCall({ chain, target: DexResolver, abi: getDexConfigsAbi, calls: dexes, permitFailure: true }),
      pexAt(currentBlock),
      pexAt(last1DaysBlock),
      pexAt(last7DaysBlock),
    ]);
    const supplyApr = (now, then, i, days) =>
      now && then ? (Number(now[`supplyToken${i}ExchangePrice`]) / Number(then[`supplyToken${i}ExchangePrice`]) - 1) * 100 * 365 / days : 0;

    const allTokens = {};
    const allDexPools = {};
    for (const [index, pool] of rawPoolReserves.entries()) {
      const [symbols, decimals] = await Promise.all([
        sdk.api2.abi.multiCall({
          chain: chain,
          abi: 'string:symbol',
          calls: [pool.token0, pool.token1],
          permitFailure: true,
        }),
        sdk.api2.abi.multiCall({
          chain: chain,
          abi: 'uint8:decimals',
          calls: [pool.token0, pool.token1],
          permitFailure: true,
        }),
      ]);

      const poolAddress = formatAddress(pool.pool);
      const token0 = getTokenInfo(chain, pool.token0, symbols[0], decimals[0]);
      const token1 = getTokenInfo(chain, pool.token1, symbols[1], decimals[1]);
      const feeRate = Number(pool.fee) / 1e6;
      const config = configs[index];
      const debtOnly = config ? !config.isSmartCollateralEnabled : false;
      const reserves = debtOnly ? pool.debtReserves : pool.collateralReserves;
      // Fluid splits each swap across the col and debt pools by √(x·y) share; only the col leg's fee reaches LPs.
      const colRoot = imaginaryRoot(pool.collateralReserves);
      const debtRoot = config?.isSmartDebtEnabled ? imaginaryRoot(pool.debtReserves) : 0;
      const colSwapShare = colRoot + debtRoot > 0 ? colRoot / (colRoot + debtRoot) : 1;

      allTokens[token0.address] = token0;
      allTokens[token1.address] = token1;
      allDexPools[poolAddress] = {
        pool: poolAddress,
        token0,
        token1,
        feeRate,
        debtOnly,
        lpFeeShare: (config ? 1 - Number(config.revenueCut) / 100 : 1) * colSwapShare,
        reserve0: Number(reserves.token0RealReserves),
        reserve1: Number(reserves.token1RealReserves),
        // oracle price of token0 in token1 (1e27 on chain, decimal-normalised)
        centerPrice: pexNow[index] ? Number(pexNow[index].centerPrice) / 1e27 : 0,
        apr1d: [supplyApr(pexNow[index], pex1d[index], 0, 1), supplyApr(pexNow[index], pex1d[index], 1, 1)],
        apr7d: [supplyApr(pexNow[index], pex7d[index], 0, 7), supplyApr(pexNow[index], pex7d[index], 1, 7)],

        // will fill below
        tvlUsd: 0,
        volumeUsd1d: 0,
        volumeUsd7d: 0,
      }
    }

    // get token price from llama coins api
    const coinLists = Object.keys(allTokens).map(token => `${chain}:${token}`);
    const coinPrices = (await utils.getPriceApiData(`/prices/current/${coinLists.toString()}`)).coins;
    for (const [coinId, coinPrice] of Object.entries(coinPrices)) {
      allTokens[formatAddress(coinId.split(':')[1])].price = Number(coinPrice.price);
    }

    for (const [address, dexPool] of Object.entries(allDexPools)) {
      let token0Price = allTokens[dexPool.token0.address].price;
      let token1Price = allTokens[dexPool.token1.address].price;
      if (!Number.isFinite(token0Price) || token0Price <= 0) token0Price = undefined;
      if (!Number.isFinite(token1Price) || token1Price <= 0) token1Price = undefined;

      // Fall back to the pool's oracle center price when coins has no price for one side.
      if (!token0Price && token1Price && dexPool.centerPrice > 0) token0Price = dexPool.centerPrice * token1Price;
      if (!token1Price && token0Price && dexPool.centerPrice > 0) token1Price = token0Price / dexPool.centerPrice;

      if (!token0Price || !token1Price) {
        console.log(`fluid-dex: skipping ${chain} ${dexPool.token0.symbol}-${dexPool.token1.symbol} (${address}), missing token price`);
        continue;
      }

      dexPool.price0 = token0Price;
      dexPool.price1 = token1Price;
      const token0Reserve = dexPool.reserve0 * token0Price / 10**dexPool.token0.decimals;
      const token1Reserve = dexPool.reserve1 * token1Price / 10**dexPool.token1.decimals;

      // update pool tvl USD
      allDexPools[address].tvlUsd = token0Reserve + token1Reserve;
      allDexPools[address].reserveUsd = [token0Reserve, token1Reserve];
    }

    const iface = new ethers.utils.Interface([EventSwap])
    const swapLogs = (await sdk.getEventLogs({
      chain: chain,
      eventAbi: EventSwap,
      targets: Object.keys(allDexPools),
      flatten: true, // !!!
      fromBlock: last7DaysBlock,
      toBlock: currentBlock,
      entireLog: true,
    })).map(log => {
      const event = iface.parseLog({
        topics: log.topics,
        data: log.data,
      });

      return {
        address: formatAddress(log.address),
        blockNumber: Number(log.blockNumber),
        args: {
          swap0to1: event.args.swap0to1,
          amountIn: Number(event.args.amountIn),
          amountOut: Number(event.args.amountOut),
        }
      }
    });

    for (const log of swapLogs) {
      let volumeUsd = 0;
      const dexPool = allDexPools[log.address];
      if (log.args.swap0to1) {
        volumeUsd = Number(log.args.amountIn) * (dexPool.price0 || 0) / 10**dexPool.token0.decimals;
      } else {
        volumeUsd = Number(log.args.amountIn) * (dexPool.price1 || 0) / 10**dexPool.token1.decimals;
      }

      if (log.blockNumber >= last1DaysBlock) {
        allDexPools[log.address].volumeUsd1d += volumeUsd;
      }
      allDexPools[log.address].volumeUsd7d += volumeUsd;
    }

    for (const p of Object.values(allDexPools).filter(pool => pool.tvlUsd > 0)) {
      const feeUsd = p.volumeUsd1d * p.feeRate * p.lpFeeShare;
      const feeUsd7d = p.volumeUsd7d * p.feeRate * p.lpFeeShare;
      // ponytail: today's reserves weight the supply APR mix and the col/debt swap split; use window averages if 7d drifts.
      const interest = (apr) => (p.reserveUsd[0] * apr[0] + p.reserveUsd[1] * apr[1]) / p.tvlUsd;

      yieldPools.push({
        chain: utils.formatChain(chain),
        project: PROJECT,
        pool: `${chain}-${p.pool}`, // there are same pools addresses
        symbol: `${p.token0.symbol}-${p.token1.symbol}`,
        underlyingTokens: [p.token0.address, p.token1.address],
        tvlUsd: p.tvlUsd,
        apyBase: p.debtOnly ? 0 : feeUsd * 100 * 365 / p.tvlUsd + interest(p.apr1d),
        apyBase7d: p.debtOnly ? 0 : feeUsd7d * 100 * 365 / 7 / p.tvlUsd + interest(p.apr7d),
        ...(p.debtOnly && { borrowMarketOnly: true }),
        volumeUsd1d: p.volumeUsd1d,
        volumeUsd7d: p.volumeUsd7d,
        url: getPoolLink(chain, Object.keys(allDexPools).indexOf(p.pool) + 1),
      })
    }
  }

  return addMerklRewardApy(yieldPools, 'fluid', (p) => p.pool.split('-').slice(1).join('-'));
};

module.exports = {
  protocolId: '5317',
  timetravel: true,
  apy: main,
};
