const sdk = require('@defillama/sdk');
const utils = require('../utils');

const PROJECT = 'btr';
const CHAIN = 'monad';
const DISPLAY_CHAIN = 'Monad';
// v2 PoolFactory (dex-evm deployments/143.deploy.json poolFactory). Its official pool
// 0xbbbbbbbd7060b1ced79c381ead40d73fcb9ae0c6 runs v14. The V1 factory
// 0xbbbbbbbbbd5e955E20F323cA1F95f8191fD0E0BF only holds a drained storageVersion-7 pool, so it is not read.
const FACTORY = '0xbbbbbbb16b9B5Fa94AD8CD35e696bEA55DB9C8B0';
const SECONDS_PER_DAY = 24 * 60 * 60;
const DAYS_PER_YEAR = 365;

// BTR DEX (AIMM) - adaptive inventory market maker. Each pool leg (base + spokes) has its own
// ERC-20 receipt (`Pool.lpToken(token)`). A leg's TVL is its total `Pool.getBuffer(token).reserves`,
// the LP position including the hook-invested tranche (dex-evm src/libraries/PoolHooksLib.sol).
// A leg's LP fees accrue on the output side of swaps, packed as `protoFee | lpFee << 128` in tokenOut
// units. Before the 12-08 v14 upgrade the pool emits `Swapped` (v13, tokenOut address). From the
// upgrade on it emits `Swap14` (dex-evm src/hot/SwapKernel.sol `_emit`): the output leg id is w0
// bits 168-175 and the fees are w3. Leg ids are not getLegs() indexes; they come from `legIdOf`, and
// a leg with ok == false is skipped. `LegsRetiered` swaps two ids (dex-evm src/PoolMigratorV14.sol),
// so the id -> token map is replayed per block across the window. `covToll` (Swap14 w5) is the
// coverage toll withheld from the gross output, not LP revenue, so it is not counted. v15 adds a
// swapper-paid anti-MEV bump in the same path: re-check this adapter when v15 ships.
// Not counted: `LiabilitySwapped` (LP-to-LP swap fees, ColdLP.sol), so apyBase is a slight underestimate.
//
// Only Monad (143) has a live pool factory; BNB (56) is a zeroed scaffold and Base/Arc have no
// pool factory record, so only monad is listed.
const SWAPPED =
  'event Swapped(address indexed sender, address indexed recipient, address indexed tokenIn, address tokenOut, uint256 amounts, uint256 fees, uint256 prices, uint256 outBook, uint256 outState)';
const SWAP14 =
  'event Swap14(uint256 w0, uint256 w1, uint256 w2, uint256 w3, uint256 w4, uint256 w5)';
const LEGS_RETIERED =
  'event LegsRetiered(uint8 indexed idA, uint8 indexed idB, address tokenA, address tokenB)';

const abi = {
  getOfficialPoolsCount:
    'function getOfficialPoolsCount() view returns (uint256)',
  officialPools: 'function officialPools(uint256) view returns (address)',
  getPoolTokens:
    'function getPoolTokens(address pool) view returns (address[])',
  getBuffer:
    'function getBuffer(address token) view returns (uint256 reserves, uint256 invested, uint256 minLiquidity)',
  lpToken: 'function lpToken(address token) view returns (address)',
  legIdOf: 'function legIdOf(address token) view returns (uint256 id, bool ok)',
};

const U128 = (1n << 128n) - 1n;

const toBigInt = (value) => BigInt(value.toString());

const normalizeTimestamp = (timestamp) =>
  timestamp === null || timestamp === undefined
    ? Math.floor(Date.now() / 1000)
    : Number(timestamp);

const getBlocks = async (timestamp) => {
  const [weekStartBlock, dayStartBlock, endBlock] = await utils.getBlocksByTime(
    [timestamp - 7 * SECONDS_PER_DAY, timestamp - SECONDS_PER_DAY, timestamp],
    CHAIN
  );
  return { weekStartBlock, dayStartBlock, endBlock };
};

const getLegs = async () => {
  const { output: count } = await sdk.api.abi.call({
    target: FACTORY,
    abi: abi.getOfficialPoolsCount,
    chain: CHAIN,
  });
  if (!Number(count)) return [];
  const { output: pools } = await sdk.api.abi.multiCall({
    target: FACTORY,
    abi: abi.officialPools,
    calls: Array.from({ length: Number(count) }, (_, i) => ({ params: [i] })),
    chain: CHAIN,
  });
  const poolAddresses = pools.map((p) => p.output);
  const { output: tokenLists } = await sdk.api.abi.multiCall({
    target: FACTORY,
    abi: abi.getPoolTokens,
    calls: poolAddresses.map((pool) => ({ params: [pool] })),
    chain: CHAIN,
  });

  const legs = [];
  tokenLists.forEach((list, i) => {
    list.output.forEach((token) =>
      legs.push({ pool: poolAddresses[i], token })
    );
  });

  const { output: buffers } = await sdk.api.abi.multiCall({
    abi: abi.getBuffer,
    calls: legs.map(({ pool, token }) => ({ target: pool, params: [token] })),
    chain: CHAIN,
  });
  const { output: lpTokens } = await sdk.api.abi.multiCall({
    abi: abi.lpToken,
    calls: legs.map(({ pool, token }) => ({ target: pool, params: [token] })),
    chain: CHAIN,
  });
  const { output: legIds } = await sdk.api.abi.multiCall({
    abi: abi.legIdOf,
    calls: legs.map(({ pool, token }) => ({ target: pool, params: [token] })),
    chain: CHAIN,
  });
  return legs.flatMap((leg, i) => {
    const idOut = legIds[i]?.output;
    if (!idOut) return [];
    // ok == false: the token has no v14 leg id. Skip it rather than read it as id 0 (USDC).
    if (String(idOut.ok ?? idOut[1]) !== 'true') return [];
    const buf = buffers[i].output;
    leg.reserves = toBigInt(buf.reserves ?? buf[0]);
    leg.id = Number(idOut.id ?? idOut[0]);
    leg.lpToken = lpTokens[i].output;
    return [leg];
  });
};

// Every LegsRetiered for the pools from `fromBlock` to `headBlock`, ascending. Not capped at the
// window end: a retier after the window still changes which token an id names at the window start.
const getRetiers = async (pools, fromBlock, headBlock) => {
  const logs = await sdk.getEventLogs({
    targets: pools,
    eventAbi: LEGS_RETIERED,
    fromBlock,
    toBlock: headBlock,
    chain: CHAIN,
  });
  return logs
    .map((log) => {
      const args = log.args ?? log;
      return {
        pool: String(log.address).toLowerCase(),
        block: Number(log.blockNumber),
        logIndex: Number(log.logIndex ?? 0),
        idA: Number(args.idA ?? args[0]),
        idB: Number(args.idB ?? args[1]),
        tokenA: String(args.tokenA ?? args[2]).toLowerCase(),
        tokenB: String(args.tokenB ?? args[3]).toLowerCase(),
      };
    })
    .sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
};

// pool -> Map(leg id -> token) at `fromBlock`. Current ids come from `legs` (legIdOf at the head).
// Rewind: each LegsRetiered carries the tokens before its swap, so the first retier at or after
// `fromBlock` for an id gives that id's token at `fromBlock`. Ids never retiered keep their head value.
const idMapAt = (legs, retiers, fromBlock) => {
  const maps = new Map();
  for (const leg of legs) {
    const pool = leg.pool.toLowerCase();
    if (!maps.has(pool)) maps.set(pool, new Map());
    maps.get(pool).set(leg.id, leg.token.toLowerCase());
  }
  const rewound = new Set();
  for (const r of retiers) {
    if (r.block < fromBlock || !maps.has(r.pool)) continue;
    for (const [id, token] of [
      [r.idA, r.tokenA],
      [r.idB, r.tokenB],
    ]) {
      const key = `${r.pool}:${id}`;
      if (rewound.has(key)) continue;
      rewound.add(key);
      maps.get(r.pool).set(id, token);
    }
  }
  return maps;
};

// One fetch for the 7-day window serves both the week and the day totals; `getFeeRevenue` filters by block.
// The 7-day window spans the 12-08 v14 upgrade. Pre-upgrade fills emit `Swapped` (tokenOut
// address), post-upgrade fills emit `Swap14` (output leg id). The pool address is unchanged and
// each fill emits exactly one of the two, so reading both topics counts every fill once.
const getSwapLogs = async (pools, fromBlock, toBlock) => {
  const [v13Logs, v14Logs] = await Promise.all(
    [SWAPPED, SWAP14].map((eventAbi) =>
      sdk.getEventLogs({
        targets: pools,
        eventAbi,
        fromBlock,
        toBlock,
        chain: CHAIN,
      })
    )
  );
  return { v13Logs, v14Logs };
};

const getFeeRevenue = (
  legs,
  retiers,
  { v13Logs, v14Logs },
  fromBlock,
  toBlock
) => {
  const pools = [...new Set(legs.map((leg) => leg.pool))];
  if (!pools.length || fromBlock >= toBlock) return new Map();
  const inRange = (block) => block >= fromBlock && block <= toBlock;
  const v13InRange = v13Logs.filter((log) => inRange(Number(log.blockNumber)));
  // Replay swaps and retiers in chain order so each Swap14 resolves its output id as of its block.
  const maps = idMapAt(legs, retiers, fromBlock);
  const timeline = [
    ...v14Logs
      .filter((log) => inRange(Number(log.blockNumber)))
      .map((log) => ({
        block: Number(log.blockNumber),
        logIndex: Number(log.logIndex ?? 0),
        log,
      })),
    ...retiers
      .filter((r) => inRange(r.block))
      .map((retier) => ({
        block: retier.block,
        logIndex: retier.logIndex,
        retier,
      })),
  ].sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);

  // Key by emitting pool + output token: two official pools can share a base asset, and keying
  // by token alone would attribute both pools' fees to every leg and overstate APY.
  //
  // Every fill counts, including BTR's own coop-arbitrage fills (CoopArb). A coop fill books a
  // protocol fee of zero but still pays a non-zero LP fee, so it is real LP revenue; while coop
  // arb was the only flow, excluding it left apyBase at zero. This matches the volume/fees
  // adapter, which counts coop fills as well.
  const accrued = new Map(); // `${pool}:${tokenOut}` (lowercase) -> BigInt lpFee in token units
  const add = (key, lpFee) =>
    accrued.set(key, (accrued.get(key) ?? 0n) + lpFee);
  for (const log of v13InRange) {
    const args = log.args ?? log;
    const pool = String(log.address).toLowerCase();
    add(
      `${pool}:${String(args.tokenOut).toLowerCase()}`,
      toBigInt(args.fees) >> 128n
    );
  }
  for (const event of timeline) {
    if (event.retier) {
      const r = event.retier;
      const m = maps.get(r.pool);
      if (!m) continue;
      // After the swap, idA holds tokenB and idB holds tokenA.
      m.set(r.idA, r.tokenB);
      m.set(r.idB, r.tokenA);
      continue;
    }
    const log = event.log;
    const args = log.args ?? log;
    const pool = String(log.address).toLowerCase();
    const outId = Number((toBigInt(args.w0) >> 168n) & 0xffn);
    const token = maps.get(pool)?.get(outId);
    if (token) add(`${pool}:${token}`, toBigInt(args.w3) >> 128n);
  }
  return accrued;
};

const apy = async (timestampArg = null) => {
  const timestamp = normalizeTimestamp(timestampArg);
  const [legs, blocks, head] = await Promise.all([
    getLegs(),
    getBlocks(timestamp),
    sdk.api.util.getLatestBlock(CHAIN),
  ]);
  if (!legs.length) return [];

  const tokens = [...new Set(legs.map((leg) => leg.token))];
  const { pricesByAddress } = await utils.getPrices(tokens, CHAIN);
  const { output: meta } = await sdk.api.abi.multiCall({
    abi: 'erc20:symbol',
    calls: tokens.map((token) => ({ target: token })),
    chain: CHAIN,
  });
  const { output: decimals } = await sdk.api.abi.multiCall({
    abi: 'erc20:decimals',
    calls: tokens.map((token) => ({ target: token })),
    chain: CHAIN,
  });
  const symbolByToken = {};
  tokens.forEach((token, i) => {
    symbolByToken[token.toLowerCase()] = meta[i].output;
  });
  const decimalsByToken = {};
  tokens.forEach((token, i) => {
    decimalsByToken[token.toLowerCase()] = Number(decimals[i].output);
  });

  const poolAddresses = [...new Set(legs.map((leg) => leg.pool))];
  const retiers = await getRetiers(
    poolAddresses,
    blocks.weekStartBlock,
    Number(head.number)
  );
  const swapLogs = await getSwapLogs(
    poolAddresses,
    blocks.weekStartBlock,
    blocks.endBlock
  );
  const dayFees = getFeeRevenue(
    legs,
    retiers,
    swapLogs,
    blocks.dayStartBlock,
    blocks.endBlock
  );
  const weekFees = getFeeRevenue(
    legs,
    retiers,
    swapLogs,
    blocks.weekStartBlock,
    blocks.endBlock
  );

  const pools = [];
  legs.forEach((leg, i) => {
    const token = leg.token.toLowerCase();
    const price = pricesByAddress[token];
    if (!Number.isFinite(price)) return; // skip unpriced legs rather than emit a wrong TVL
    const decimalsForLeg = decimalsByToken[token];
    const scale = 10 ** decimalsForLeg;
    // Total reserves (including the hook-invested tranche): the LP position, which is also the
    // apy denominator.
    const reserveAmount = Number(leg.reserves) / scale;
    const tvlUsd = reserveAmount * price;
    if (!Number.isFinite(tvlUsd) || tvlUsd <= 0) return;
    const feeKey = `${leg.pool.toLowerCase()}:${token}`;
    const dayFeeUsd = (Number(dayFees.get(feeKey) ?? 0n) / scale) * price;
    const weekFeeUsd = (Number(weekFees.get(feeKey) ?? 0n) / scale) * price;

    pools.push({
      pool: `${leg.lpToken.toLowerCase()}-${CHAIN}`,
      chain: DISPLAY_CHAIN,
      project: PROJECT,
      symbol: symbolByToken[token],
      tvlUsd,
      apyBase: (dayFeeUsd / tvlUsd) * DAYS_PER_YEAR * 100,
      apyBase7d: (weekFeeUsd / tvlUsd) * (DAYS_PER_YEAR / 7) * 100,
      underlyingTokens: [leg.token],
      token: leg.lpToken,
      url: 'https://btr.markets',
    });
  });

  return pools.filter((pool) => utils.keepFinite(pool));
};

module.exports = {
  timetravel: false,
  protocolId: '9073', // DefiLlama protocol id for slug `btr`
  apy,
  url: 'https://btr.markets',
};
