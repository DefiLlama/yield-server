const sdk = require('@defillama/sdk');
const utils = require('../utils');

const PROJECT = 'raphael-exchange-amm';
const CHAIN = 'robinhood';

const FACTORY = '0x1A6745F84099Fa7E84D1f3B34c23482865194bd1';
const VOTER = '0x81024323a84Ae2DCaCee4E1d4087Cc2fb424fb27';
const RAPH = '0x325Ed5a3617B1EaAB6ebeEfCc2Af084beEf49ecE';
const WETH_RAPH_POOL = '0xCC6e395c870E36AEC40ace400c32FD253966415e';

const ZERO = '0x0000000000000000000000000000000000000000';
const DAY = 86400;
const YEAR = 365 * DAY;
// pools below this are not stored by the yield server, so skip their logs
const MIN_TVL_USD = 1000;

const METADATA_ABI =
  'function metadata() view returns (uint256 dec0, uint256 dec1, uint256 r0, uint256 r1, bool st, address t0, address t1)';
const SWAP_EVENT =
  'event Swap(address indexed sender, address indexed to, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out)';

const multiCall = (abi, calls, options = {}) =>
  sdk.api2.abi.multiCall({ abi, calls, chain: CHAIN, ...options });

const apy = async () => {
  const now = Math.floor(Date.now() / 1000);

  const length = await sdk.api2.abi.call({
    target: FACTORY,
    abi: 'uint256:allPoolsLength',
    chain: CHAIN,
  });
  const pools = await multiCall(
    'function allPools(uint256) view returns (address)',
    [...Array(Number(length)).keys()].map((i) => ({ params: [i] })),
    { target: FACTORY }
  );

  const [metadata, supplies, gauges] = await Promise.all([
    multiCall(METADATA_ABI, pools),
    multiCall('erc20:totalSupply', pools),
    multiCall(
      'function gauges(address) view returns (address)',
      pools.map((p) => ({ params: [p] })),
      { target: VOTER }
    ),
  ]);

  const tokens = [...new Set(metadata.flatMap((m) => [m.t0, m.t1]))];
  const gauged = gauges.filter((g) => g !== ZERO);
  const [
    symbols,
    fees,
    stakedSupplies,
    rewardRates,
    periodFinishes,
    { pricesByAddress: prices },
  ] = await Promise.all([
    multiCall('erc20:symbol', tokens, { permitFailure: true }),
    multiCall(
      'function getFee(address, bool) view returns (uint256)',
      pools.map((p, i) => ({ params: [p, metadata[i].st] })),
      { target: FACTORY }
    ),
    multiCall('uint256:totalSupply', gauged),
    multiCall('uint256:rewardRate', gauged),
    multiCall('uint256:periodFinish', gauged),
    utils.getPrices([...tokens, RAPH], CHAIN),
  ]);

  // RAPH has no listed price: value it against WETH in its main (volatile) pool
  const raph = RAPH.toLowerCase();
  if (prices[raph] === undefined) {
    const m =
      metadata[
        pools.findIndex((p) => p.toLowerCase() === WETH_RAPH_POOL.toLowerCase())
      ];
    const raphIs0 = m.t0.toLowerCase() === raph;
    const weth = (raphIs0 ? m.t1 : m.t0).toLowerCase();
    const r0 = m.r0 / m.dec0;
    const r1 = m.r1 / m.dec1;
    prices[raph] = prices[weth] * (raphIs0 ? r1 / r0 : r0 / r1);
  }
  // without a RAPH price every reward would be wrong, so keep the last stored values
  if (!(prices[raph] > 0)) throw new Error(`${PROJECT}: no RAPH price`);

  const symbolOf = Object.fromEntries(tokens.map((t, i) => [t, symbols[i]]));
  const gaugeInfo = Object.fromEntries(
    gauged.map((g, i) => [
      g,
      {
        staked: Number(stakedSupplies[i]),
        // rewardRate stays set after periodFinish, but nothing accrues past it
        raphPerSecond:
          Number(periodFinishes[i]) > now ? rewardRates[i] / 1e18 : 0,
      },
    ])
  );

  const data = pools
    .map((pool, i) => {
      const m = metadata[i];
      const price0 = prices[m.t0.toLowerCase()];
      const price1 = prices[m.t1.toLowerCase()];
      return {
        pool,
        ...m,
        price0,
        price1,
        fee: fees[i] / 1e4,
        stakedRatio: (gaugeInfo[gauges[i]]?.staked ?? 0) / supplies[i],
        raphPerSecond: gaugeInfo[gauges[i]]?.raphPerSecond ?? 0,
        tvlUsd: (m.r0 / m.dec0) * price0 + (m.r1 / m.dec1) * price1,
      };
    })
    .filter((p) => symbolOf[p.t0] && symbolOf[p.t1] && p.tvlUsd >= MIN_TVL_USD);

  const [fromBlock] = await utils.getBlocksByTime([now - DAY], CHAIN);
  const toBlock = (await sdk.api.util.getLatestBlock(CHAIN)).number;

  const result = [];
  for (const p of data) {
    const logs = await sdk.getEventLogs({
      chain: CHAIN,
      target: p.pool,
      eventAbi: SWAP_EVENT,
      fromBlock,
      toBlock,
      onlyArgs: true,
    });
    const volumeUsd1d = logs.reduce(
      (sum, l) =>
        sum +
        (Number(l.amount0In) / p.dec0) * p.price0 +
        (Number(l.amount1In) / p.dec1) * p.price1,
      0
    );

    // only staked LP earns emissions
    const stakedUsd = p.tvlUsd * p.stakedRatio;
    const apyReward =
      stakedUsd > 0
        ? (p.raphPerSecond * prices[raph] * YEAR * 100) / stakedUsd
        : 0;

    // Staked LP gives its swap fees to veRAPH voters and unstaked LP earns no emissions,
    // so the two are never earned together: report fees only where there are no emissions.
    const hasRewards = p.raphPerSecond > 0 && stakedUsd > 0;
    const apyBase = hasRewards
      ? 0
      : (volumeUsd1d * p.fee * 365 * 100) / p.tvlUsd;

    result.push({
      pool: `${p.pool}-${CHAIN}`.toLowerCase(),
      chain: utils.formatChain(CHAIN),
      project: PROJECT,
      symbol: `${symbolOf[p.t0]}-${symbolOf[p.t1]}`,
      tvlUsd: p.tvlUsd,
      apyBase,
      apyReward,
      rewardTokens: apyReward > 0 ? [RAPH] : [],
      underlyingTokens: [p.t0, p.t1],
      poolMeta: `${p.st ? 'Stable' : 'Volatile'} - ${Number(
        (p.fee * 100).toFixed(4)
      )}%`,
      url: `https://www.raphael.exchange/liquidity/pool/${p.pool}`,
      volumeUsd1d,
    });
  }

  return result.filter((p) => utils.keepFinite(p));
};

module.exports = {
  protocolId: '8538',
  timetravel: false,
  apy,
  url: 'https://www.raphael.exchange/liquidity',
};
