const sdk = require('@defillama/sdk');
const utils = require('../utils');

const PROJECT = 'horizon.win';
const CHAIN = 'ethereum';
const APP = 'https://app.horizon.win/vaults';

const VAULT_FACTORY = '0x69D33048C678bfBcb03095d57947933d1f19bC3f';
const EMISSIONS = '0x3d5c1128263FC1faC4E8a73e021a93c77e2D0B21';
const HORIZON = '0x1d3D7EeF805Eb51B6B6cBE146E3c1F3dE6F590c3'.toLowerCase();
const ZERO = '0x0000000000000000000000000000000000000000';

const DAY = 24 * 60 * 60;
const TWAP_SECONDS = 60 * 60;
const LOOKBACK_DAYS = 14;

const FEES_ROUTED =
  'event FeesRouted(address indexed vault, uint256 protocol0, uint256 protocol1, uint256 strategist0, uint256 strategist1, uint256 remainder0, uint256 remainder1)';

const multiCall = async (abi, calls) =>
  (
    await sdk.api.abi.multiCall({
      abi,
      calls: calls.map((c) => (typeof c === 'string' ? { target: c } : c)),
      chain: CHAIN,
      permitFailure: true,
    })
  ).output.map((o) => (o.success ? o.output : null));

const getVaults = async () => {
  const count = Number(
    (
      await sdk.api.abi.call({
        target: VAULT_FACTORY,
        abi: 'uint256:allVaultsLength',
        chain: CHAIN,
      })
    ).output
  );
  const addresses = await multiCall(
    'function allVaults(uint256) view returns (address)',
    [...Array(count).keys()].map((i) => ({
      target: VAULT_FACTORY,
      params: [i],
    }))
  );
  const onEmissions = addresses.map((v) => ({
    target: EMISSIONS,
    params: [v],
  }));

  const [
    token0,
    token1,
    amounts,
    supply,
    pool,
    fee,
    feeManager,
    staking,
    rate,
  ] = await Promise.all([
    multiCall('address:token0', addresses),
    multiCall('address:token1', addresses),
    multiCall(
      'function getTotalAmounts() view returns (uint256 amount0, uint256 amount1)',
      addresses
    ),
    multiCall('uint256:totalSupply', addresses),
    multiCall('address:pool', addresses),
    multiCall('uint24:fee', addresses),
    multiCall('address:feeManager', addresses),
    multiCall(
      'function stakingOf(address) view returns (address)',
      onEmissions
    ),
    // HORIZON per second this vault's stakers receive now
    multiCall(
      'function effectiveRatePerSecond(address) view returns (uint256)',
      onEmissions
    ),
  ]);
  const staked = await multiCall(
    'uint256:totalSupply',
    staking.map((s) => s ?? ZERO)
  );

  return addresses
    .map((address, i) => ({
      address,
      token0: token0[i]?.toLowerCase(),
      token1: token1[i]?.toLowerCase(),
      amount0: amounts[i]?.amount0,
      amount1: amounts[i]?.amount1,
      supply: Number(supply[i]),
      pool: pool[i],
      fee: fee[i],
      feeManager: feeManager[i],
      staking: staking[i],
      staked: Number(staked[i] ?? 0),
      rate: Number(rate[i] ?? 0) / 1e18,
    }))
    .filter((v) => v.token0 && v.token1 && v.amount0 != null && v.supply > 0);
};

// Several vault tokens, HORIZON included, have no price on coins.llama.fi. They
// are priced with the 1h time-weighted price of the Uniswap V3 pool that a vault
// provides liquidity to, against the pool's other token. When a token has
// several such pools, the one holding the most of the other token (in USD) is
// used. Without this, the unpriced side would count as $0 and overstate apy.
const addPoolPrices = async (prices, vaults, decimals) => {
  const v3 = vaults.filter((v) => v.pool);
  const [observed, balances0, balances1] = await Promise.all([
    multiCall(
      'function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)',
      v3.map((v) => ({ target: v.pool, params: [[TWAP_SECONDS, 0]] }))
    ),
    multiCall(
      'erc20:balanceOf',
      v3.map((v) => ({ target: v.token0, params: [v.pool] }))
    ),
    multiCall(
      'erc20:balanceOf',
      v3.map((v) => ({ target: v.token1, params: [v.pool] }))
    ),
  ]);

  const quotes = v3.flatMap((v, i) => {
    if (!observed[i] || balances0[i] == null || balances1[i] == null) return [];
    const [before, now] = observed[i].tickCumulatives.map(Number);
    // token1 per token0, in whole tokens
    const ratio =
      1.0001 ** ((now - before) / TWAP_SECONDS) *
      10 ** (decimals[v.token0] - decimals[v.token1]);
    const amount0 = balances0[i] / 10 ** decimals[v.token0];
    const amount1 = balances1[i] / 10 ** decimals[v.token1];
    return [
      { token: v.token0, ref: v.token1, refAmount: amount1, inRef: ratio },
      { token: v.token1, ref: v.token0, refAmount: amount0, inRef: 1 / ratio },
    ];
  });

  // a token can be paired with one that was itself priced in the round before
  while (true) {
    const best = {};
    for (const { token, ref, refAmount, inRef } of quotes) {
      if (prices[token] || !prices[ref]) continue;
      const depth = refAmount * prices[ref];
      if (!best[token] || depth > best[token].depth)
        best[token] = { depth, price: inRef * prices[ref] };
    }
    if (!Object.keys(best).length) return;
    for (const token in best) prices[token] = best[token].price;
  }
};

// Fees a vault distributed per day, net of the performance fee, averaged over the
// last `days`. Fees are counted when a vault collects them from its position,
// which can be more than a day apart, so each collection is spread over the time
// since the previous one. Fees not collected yet are left out.
const feesPerDay = (logs, days, toBlock, blocksPerDay) => {
  const windowStart = toBlock - days * blocksPerDay;
  const total = [0, 0];
  for (let i = 1; i < logs.length; i++) {
    const from = logs[i - 1].blockNumber;
    const to = logs[i].blockNumber;
    if (to <= windowStart) continue;
    const share =
      to > from ? (to - Math.max(from, windowStart)) / (to - from) : 1;
    total[0] += Number(logs[i].args.remainder0) * share;
    total[1] += Number(logs[i].args.remainder1) * share;
  }
  return total.map((t) => t / days);
};

const apy = async () => {
  const now = Math.floor(Date.now() / 1000);
  const [vaults, [fromBlock, toBlock]] = await Promise.all([
    getVaults(),
    utils.getBlocksByTime([now - LOOKBACK_DAYS * DAY, now], CHAIN),
  ]);
  const blocksPerDay = (toBlock - fromBlock) / LOOKBACK_DAYS;

  const tokens = [
    ...new Set([HORIZON, ...vaults.flatMap((v) => [v.token0, v.token1])]),
  ];
  const [decimalsList, symbolList, { pricesByAddress: prices }, logs] =
    await Promise.all([
      multiCall('erc20:decimals', tokens),
      multiCall('erc20:symbol', tokens),
      utils.getPrices(tokens, CHAIN),
      sdk.getEventLogs({
        targets: [...new Set(vaults.map((v) => v.feeManager).filter(Boolean))],
        eventAbi: FEES_ROUTED,
        fromBlock,
        toBlock,
        chain: CHAIN,
      }),
    ]);
  const decimals = Object.fromEntries(
    tokens.map((t, i) => [t, Number(decimalsList[i])])
  );
  const symbols = Object.fromEntries(tokens.map((t, i) => [t, symbolList[i]]));
  await addPoolPrices(prices, vaults, decimals);

  logs.sort((a, b) => a.blockNumber - b.blockNumber);

  return vaults
    .flatMap((v) => {
      if (!prices[v.token0] || !prices[v.token1]) return [];
      const usd = (raw0, raw1) =>
        (raw0 / 10 ** decimals[v.token0]) * prices[v.token0] +
        (raw1 / 10 ** decimals[v.token1]) * prices[v.token1];

      const vaultTvl = usd(v.amount0, v.amount1);
      const stakedTvl = vaultTvl * Math.min(1, v.staked / v.supply);
      const vaultLogs = logs.filter(
        (l) => l.args.vault.toLowerCase() === v.address.toLowerCase()
      );
      const feeApr = (days) =>
        ((usd(...feesPerDay(vaultLogs, days, toBlock, blocksPerDay)) * 365) /
          vaultTvl) *
        100;

      const common = {
        chain: utils.formatChain(CHAIN),
        project: PROJECT,
        symbol: `${symbols[v.token0]}-${symbols[v.token1]}`,
        underlyingTokens: [v.token0, v.token1],
        url: `${APP}/${v.address}`,
      };
      const feeTier = v.fee ? `${v.fee / 1e4}% fee tier, ` : '';

      // A vault share earns either trading fees or HORIZON, never both: once it is
      // staked, its part of the fees goes to veHORIZON voters. The two are listed
      // as separate pools, each with its own part of the vault's TVL.
      return [
        {
          ...common,
          pool: `${v.address}-${CHAIN}`.toLowerCase(),
          token: v.address,
          tvlUsd: vaultTvl - stakedTvl,
          apyBase: feeApr(1),
          apyBase7d: feeApr(7),
          poolMeta: `${feeTier}unstaked, earns trading fees`,
        },
        stakedTvl > 0 &&
          prices[HORIZON] && {
            ...common,
            pool: `${v.staking}-${CHAIN}`.toLowerCase(),
            token: v.staking,
            tvlUsd: stakedTvl,
            apyReward:
              ((v.rate * DAY * 365 * prices[HORIZON]) / stakedTvl) * 100,
            rewardTokens: [HORIZON],
            poolMeta: `${feeTier}staked, earns HORIZON`,
          },
      ];
    })
    .filter((p) => p && p.tvlUsd >= utils.MIN_TVL_USD && utils.keepFinite(p));
};

module.exports = {
  protocolId: '9783',
  timetravel: false,
  apy,
  url: APP,
};
