const sdk = require('@defillama/sdk');
const { ethers } = require('ethers');
const { units } = require('./model');

// Same V4 principal lens as the upstream uniswap-v4 adapter.
const reservesLens = '0x0000001b173C3bbF3984D417d8614E3eed34865B';
const reservesAbi =
  'function getPoolTVLBatch(address manager, tuple(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)[] keys) view returns (tuple(uint256 coreAmount0, uint256 coreAmount1, uint256 hookReserves0, uint256 hookReserves1, uint256 hookEffective0, uint256 hookEffective1, uint160 sqrtPriceX96, int24 tick, uint128 activeLiquidity, uint256 blockNumber, address statsProvider, uint16 hookPermissions, bool hasCustomAccounting, uint8 statsStatus)[])';
const poolKeyTypes = ['address', 'address', 'uint24', 'int24', 'address'];

async function v3Balances(api, pools) {
  if (!pools.length) return [];
  const results = await api.multiCall({
    abi: 'erc20:balanceOf',
    permitFailure: true,
    calls: pools.flatMap((pool) =>
      [pool.token0.id, pool.token1.id].map((target) => ({
        target,
        params: [pool.id],
      }))
    ),
  });
  return pools.map((pool, i) => [
    pool.id,
    [results[i * 2], results[i * 2 + 1]],
  ]);
}

async function v4Balances(api, manager, markets) {
  if (!markets.length || !manager) return [];
  const keys = await api.multiCall({
    abi: 'function poolKey() view returns (bytes)',
    permitFailure: true,
    calls: markets.map(({ id }) => id),
  });
  const calls = markets.flatMap(({ underlyingPool }, index) => {
    const key = keys[index];
    if (!key || ethers.utils.keccak256(key) !== underlyingPool.id) return [];
    const values = [...ethers.utils.defaultAbiCoder.decode(poolKeyTypes, key)];
    return [{ poolId: underlyingPool.id, params: [manager, [values]] }];
  });
  // The lens scans ticks; individual eth_calls keep gas limits independent per pool.
  const results = await Promise.all(
    calls.map(({ params }) =>
      api.call({
        target: reservesLens,
        abi: reservesAbi,
        params,
        permitFailure: true,
      })
    )
  );
  return calls.map(({ poolId }, index) => {
    const reserves = results[index]?.[0];
    return [poolId, reserves && [reserves.coreAmount0, reserves.coreAmount1]];
  });
}

async function underlyingBalances(config, markets) {
  const unique = [
    ...new Map(
      markets.map((market) => [market.underlyingPool.id, market])
    ).values(),
  ];
  const api = new sdk.ChainApi({ chain: config.slug });
  const [v3, v4] = await Promise.all([
    v3Balances(
      api,
      unique
        .filter(({ underlyingPool }) => !underlyingPool.isV4Pool)
        .map(({ underlyingPool }) => underlyingPool)
    ),
    v4Balances(
      api,
      config.poolManager,
      unique.filter(({ underlyingPool }) => underlyingPool.isV4Pool)
    ),
  ]);
  return new Map([...v3, ...v4]);
}

function poolTvlUsd(chain, pool, balances, prices) {
  if (!balances || balances.some((amount) => amount == null)) return undefined;
  const tokens = [pool.token0, pool.token1];
  const tvl = tokens.reduce((sum, token, index) => {
    const price = prices[`${chain}:${token.id}`]?.price;
    return price > 0
      ? sum + units(balances[index], Number(token.decimals)) * price
      : NaN;
  }, 0);
  return Number.isFinite(tvl) && tvl > 0 ? tvl : undefined;
}

module.exports = { underlyingBalances, poolTvlUsd };
