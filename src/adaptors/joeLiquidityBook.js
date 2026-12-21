const sdk = require('@defillama/sdk');
const { ethers } = require('ethers');
const utils = require('./utils');

// Same Swap layout as dimension-adapters/helpers/joe.ts for both LB versions.
// Each bytes32 packs token X in the low 128 bits and Y in the high 128 bits.
const swapInterface = new ethers.utils.Interface([
  'event Swap(address indexed sender, address indexed to, uint24 id, bytes32 amountsIn, bytes32 amountsOut, uint24 volatilityAccumulator, bytes32 totalFees, bytes32 protocolFees)',
]);

const binPrice = (step, id) => (1 + step / 1e4) ** (Number(id) - 2 ** 23);

function getTvl([x, y], priceX, priceY, step, activeId) {
  const usdX = Number(x) * priceX;
  const usdY = Number(y) * priceY;
  if (priceX && priceY) return usdX + usdY;

  // Bin prices are in raw units. Cap an unpriced side at the known side.
  const rate = binPrice(step, activeId);
  if (!Number.isFinite(rate) || rate <= 0) return usdX + usdY;
  const implied = priceX
    ? (Number(y) / rate) * priceX
    : Number(x) * rate * priceY;
  return usdX + usdY + Math.min(usdX + usdY, implied);
}

function getActivity(swaps, priceX, priceY, step) {
  let volumeUsd1d = 0;
  let feesUsd = 0;
  for (const swap of swaps) {
    // Each event covers one bin, with a fee in the input token only.
    const inputX = BigInt(swap.amountsIn) < 2n ** 128n;
    const amount = (packed) => BigInt(packed) >> (inputX ? 0n : 128n);
    const price = inputX
      ? priceX || priceY * binPrice(step, swap.id)
      : priceY || priceX / binPrice(step, swap.id);
    volumeUsd1d += Number(amount(swap.amountsIn)) * price;
    feesUsd +=
      Number(amount(swap.totalFees) - amount(swap.protocolFees)) * price;
  }
  return { volumeUsd1d, feesUsd };
}

async function getPools(version, network, factory) {
  const chain = network === 'avalanche' ? 'avax' : network;
  const { block, timestamp } = await sdk.blocks.getLatestBlock(chain);
  const api = new sdk.ChainApi({ chain, block });
  const [fromBlock] = await utils.getBlocksByTime([timestamp - 86400], chain);
  const [pairs, logs] = await Promise.all([
    api.fetchList({
      target: factory,
      lengthAbi: 'getNumberOfLBPairs',
      itemAbi: 'getLBPairAtIndex',
    }),
    // One topic scan per chain avoids a day of RPC log queries per pair.
    sdk.getEventLogs({
      chain,
      fromBlock: fromBlock + 1,
      toBlock: block,
      topic: swapInterface.getEventTopic('Swap'),
      noTarget: true,
      entireLog: true,
    }),
  ]);

  const swaps = new Map(pairs.map((pair) => [pair.toLowerCase(), []]));
  // Unrelated contracts can emit the same topic. Decode only factory pairs.
  for (const log of logs) {
    const pairSwaps = swaps.get(log.address.toLowerCase());
    if (!pairSwaps) continue;
    pairSwaps.push(swapInterface.parseLog(log).args);
  }

  // The v2.2 factory includes thousands of dormant launches. Pricing all
  // of them exhausts the price API limit before we reach the active pools.
  const calls = [...swaps.keys()].filter(
    (pair) => version !== '2.2' || swaps.get(pair).length
  );
  if (!calls.length) return [];

  const [xs, ys, steps, ids, reserves] = await Promise.all(
    [
      'address:getTokenX',
      'address:getTokenY',
      'uint16:getBinStep',
      'uint24:getActiveId',
      'function getReserves() view returns (uint128, uint128)',
    ].map((abi) => api.multiCall({ abi, calls }))
  );

  const tokens = [...new Set([...xs, ...ys].map((t) => t.toLowerCase()))];
  const [coins, symbols, decimals] = await Promise.all([
    utils.getPriceApiCoins(tokens.map((t) => chain + ':' + t)),
    api.multiCall({ abi: 'erc20:symbol', calls: tokens, permitFailure: true }),
    api.multiCall({
      abi: 'erc20:decimals',
      calls: tokens,
      permitFailure: true,
    }),
  ]);
  const meta = {};
  tokens.forEach((token, i) => {
    const coin = coins[chain + ':' + token];
    const scale = decimals[i] ?? coin?.decimals;
    meta[token] = {
      symbol: symbols[i] || coin?.symbol,
      price: coin?.price > 0 && scale != null ? coin.price / 10 ** scale : 0,
    };
  });

  const pools = [];
  const route = 'v' + version.replace('.', '');
  calls.forEach((pair, i) => {
    const x = xs[i].toLowerCase();
    const y = ys[i].toLowerCase();
    const { price: px, symbol: sx } = meta[x];
    const { price: py, symbol: sy } = meta[y];
    if (!sx || !sy || (!px && !py)) return;
    const step = steps[i];
    const tvlUsd = getTvl(reserves[i], px, py, step, ids[i]);
    if (tvlUsd < utils.MIN_TVL_USD) return;
    const { volumeUsd1d, feesUsd } = getActivity(swaps.get(pair), px, py, step);
    pools.push({
      pool: `${pair}-${network}`,
      chain: utils.formatChain(network),
      project: `joe-v${version}`,
      symbol: `${sx}-${sy}`,
      underlyingTokens: [x, y],
      tvlUsd,
      apyBase: (feesUsd * 365 * 100) / tvlUsd,
      volumeUsd1d,
      url: `https://lfj.gg/${network}/pool/${route}/${x}/${y}/${step}`,
    });
  });
  return pools
    .filter(utils.keepFinite)
    .sort((a, b) => b.volumeUsd1d - a.volumeUsd1d)
    .slice(0, 100);
}

module.exports = (version, factories) => async () => {
  const results = await Promise.allSettled(
    Object.entries(factories).map(([network, factory]) =>
      getPools(version, network, factory)
    )
  );
  const pools = [];
  for (const result of results) {
    if (result.status === 'fulfilled') pools.push(...result.value);
    else console.error(result.reason.message);
  }
  if (results.every((r) => r.status === 'rejected')) throw results[0].reason;
  return pools;
};
