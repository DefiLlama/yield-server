const sdk = require('@defillama/sdk');
const { ethers } = require('ethers');
const utils = require('../utils');

const CHAIN = 'ethereum';
const PROJECT = 'flex';
const REGISTRY = '0x9117440a7d03238905d1c8908157bd7a547c77c8';
const BASE_URL = 'https://flexmeow.com';

const ENDORSED_STATUS = 1n; // Status.ENDORSED flag bit in registry.vy
const ONE_YEAR = 31_536_000n; // _ONE_YEAR in trove_manager.vy
const WAD = 10n ** 18n;
const MAX_BPS = 10_000n;
const MAX_UINT256 = (1n << 256n) - 1n;
const LTV_SCALE = 1_000_000n;

const ABIS = {
  getAllMarkets: 'address[]:get_all_markets',
  marketStatus: 'function market_status(address) view returns (uint256)',
  collateralToken: 'address:collateral_token',
  borrowToken: 'address:borrow_token',
  lender: 'address:lender',
  totalDebt: 'uint256:total_debt',
  totalWeightedDebt: 'uint256:total_weighted_debt',
  lastDebtUpdateTime: 'uint256:last_debt_update_time',
  collateralBalance: 'uint256:collateral_balance',
  borrowTokenPrecision: 'uint256:borrow_token_precision',
  minimumCollateralRatio: 'uint256:minimum_collateral_ratio',
  unclaimedProtocolFees: 'uint256:unclaimed_protocol_fees',
  performanceFee: 'uint16:performanceFee',
  depositLimit: 'uint256:depositLimit',
  isShutdown: 'bool:isShutdown',
  totalSupply: 'uint256:totalSupply',
  convertToAssets: 'function convertToAssets(uint256) view returns (uint256)',
};

const toUnits = (raw, decimals) =>
  Number(ethers.utils.formatUnits(raw.toString(), decimals));

const multiCall = (abi, calls, block, permitFailure = false) =>
  sdk.api.abi
    .multiCall({
      abi,
      calls,
      chain: CHAIN,
      block,
      permitFailure,
    })
    .then((res) => res.output.map((entry) => entry.output));

const apy = async () => {
  const latestBlock = await sdk.api.util.getLatestBlock(CHAIN);
  const block = latestBlock.number;
  const blockTimestamp = BigInt(latestBlock.timestamp);

  const allMarkets = (
    await sdk.api.abi.call({
      target: REGISTRY,
      abi: ABIS.getAllMarkets,
      chain: CHAIN,
      block,
    })
  ).output;
  if (!allMarkets || allMarkets.length === 0) return [];

  const statuses = await multiCall(
    ABIS.marketStatus,
    allMarkets.map((market) => ({ target: REGISTRY, params: [market] })),
    block
  );

  const troveManagers = allMarkets.filter(
    (_, i) => statuses[i] != null && BigInt(statuses[i]) === ENDORSED_STATUS
  );
  if (troveManagers.length === 0) return [];

  const marketCalls = troveManagers.map((target) => ({ target }));
  const [
    collTokensRaw,
    borrowTokensRaw,
    lendersRaw,
    totalDebtsRaw,
    totalWeightedDebtsRaw,
    lastDebtUpdateTimesRaw,
    collBalancesRaw,
    precisionsRaw,
    mcrsRaw,
    unclaimedFeesRaw,
  ] = await Promise.all([
    multiCall(ABIS.collateralToken, marketCalls, block),
    multiCall(ABIS.borrowToken, marketCalls, block),
    multiCall(ABIS.lender, marketCalls, block),
    multiCall(ABIS.totalDebt, marketCalls, block),
    multiCall(ABIS.totalWeightedDebt, marketCalls, block),
    multiCall(ABIS.lastDebtUpdateTime, marketCalls, block),
    multiCall(ABIS.collateralBalance, marketCalls, block),
    multiCall(ABIS.borrowTokenPrecision, marketCalls, block),
    multiCall(ABIS.minimumCollateralRatio, marketCalls, block),
    multiCall(ABIS.unclaimedProtocolFees, marketCalls, block, true),
  ]);

  const markets = troveManagers
    .map((troveManager, i) => ({
      troveManager: troveManager.toLowerCase(),
      collToken: collTokensRaw[i]?.toLowerCase(),
      borrowToken: borrowTokensRaw[i]?.toLowerCase(),
      lender: lendersRaw[i]?.toLowerCase(),
      totalDebt: totalDebtsRaw[i] != null ? BigInt(totalDebtsRaw[i]) : 0n,
      totalWeightedDebt:
        totalWeightedDebtsRaw[i] != null ? BigInt(totalWeightedDebtsRaw[i]) : 0n,
      lastUpdate:
        lastDebtUpdateTimesRaw[i] != null
          ? BigInt(lastDebtUpdateTimesRaw[i])
          : blockTimestamp,
      collBal: collBalancesRaw[i] != null ? BigInt(collBalancesRaw[i]) : 0n,
      prec: precisionsRaw[i] != null ? BigInt(precisionsRaw[i]) : 0n,
      mcr: mcrsRaw[i] != null ? BigInt(mcrsRaw[i]) : 0n,
      unclaimedFees:
        unclaimedFeesRaw[i] != null ? BigInt(unclaimedFeesRaw[i]) : 0n,
    }))
    .filter(
      (m) =>
        m.collToken && m.borrowToken && m.lender && m.prec > 0n && m.mcr > 0n
    );
  if (markets.length === 0) return [];

  const uniqueTokens = [
    ...new Set(markets.flatMap((m) => [m.collToken, m.borrowToken])),
  ];
  const tokenCalls = uniqueTokens.map((target) => ({ target }));
  const lenderCalls = markets.map((m) => ({ target: m.lender }));

  const [
    symbolsOut,
    decimalsOut,
    idleBalancesRaw,
    perfFeesRaw,
    depositLimitsRaw,
    isShutdownsRaw,
    lenderSuppliesRaw,
    shareDecimalsRaw,
  ] = await Promise.all([
    multiCall('erc20:symbol', tokenCalls, block),
    multiCall('erc20:decimals', tokenCalls, block),
    multiCall(
      'erc20:balanceOf',
      markets.map((m) => ({ target: m.borrowToken, params: [m.lender] })),
      block
    ),
    multiCall(ABIS.performanceFee, lenderCalls, block),
    multiCall(ABIS.depositLimit, lenderCalls, block),
    multiCall(ABIS.isShutdown, lenderCalls, block),
    multiCall(ABIS.totalSupply, lenderCalls, block),
    multiCall('erc20:decimals', lenderCalls, block),
  ]);

  const tokenMeta = {};
  uniqueTokens.forEach((addr, i) => {
    tokenMeta[addr] = {
      symbol: symbolsOut[i],
      decimals: decimalsOut[i] != null ? Number(decimalsOut[i]) : null,
    };
  });

  const [assetsPerShareOut, { pricesByAddress }] = await Promise.all([
    multiCall(
      ABIS.convertToAssets,
      markets.map((m, i) => {
        const shareDec =
          shareDecimalsRaw[i] != null ? Number(shareDecimalsRaw[i]) : 18;
        return {
          target: m.lender,
          params: [(10n ** BigInt(shareDec)).toString()],
        };
      }),
      block,
      true
    ),
    utils.getPrices(uniqueTokens, CHAIN),
  ]);

  const chain = utils.formatChain(CHAIN);
  const pools = [];

  for (let i = 0; i < markets.length; i++) {
    const m = markets[i];
    const collMeta = tokenMeta[m.collToken];
    const borrowMeta = tokenMeta[m.borrowToken];
    if (
      !collMeta?.symbol ||
      !borrowMeta?.symbol ||
      collMeta.decimals == null ||
      borrowMeta.decimals == null
    ) {
      continue;
    }

    const collPrice = pricesByAddress[m.collToken];
    const borrowPrice = pricesByAddress[m.borrowToken];
    if (!Number.isFinite(borrowPrice) || borrowPrice <= 0) continue;

    // Mirror trove_manager._sync_total_debt ceiling division for accrued interest
    const elapsed = blockTimestamp > m.lastUpdate ? blockTimestamp - m.lastUpdate : 0n;
    const denom = ONE_YEAR * m.prec;
    const num = m.totalWeightedDebt * elapsed;
    const pendingInterest = num === 0n ? 0n : (num + denom - 1n) / denom;
    const syncedTotalDebt = m.totalDebt + pendingInterest;

    // Mirror Lender._harvestAndReport: idle + synced debt - unclaimed protocol fees
    const idleLiquidity =
      idleBalancesRaw[i] != null ? BigInt(idleBalancesRaw[i]) : 0n;
    const grossLenderAssets = idleLiquidity + syncedTotalDebt;
    const lenderDepositsRaw =
      grossLenderAssets > m.unclaimedFees
        ? grossLenderAssets - m.unclaimedFees
        : 0n;

    const lenderTotalSupplyUsd =
      toUnits(lenderDepositsRaw, borrowMeta.decimals) * borrowPrice;
    const totalBorrowUsd =
      toUnits(syncedTotalDebt, borrowMeta.decimals) * borrowPrice;
    const availableBorrowUsd = Math.max(0, lenderTotalSupplyUsd - totalBorrowUsd);

    const perfFeeBps = perfFeesRaw[i] != null ? BigInt(perfFeesRaw[i]) : 0n;
    const depositLimit =
      depositLimitsRaw[i] != null ? BigInt(depositLimitsRaw[i]) : MAX_UINT256;
    const isFrozen = Boolean(isShutdownsRaw[i]) || depositLimit === 0n;
    const lenderTotalSupply =
      lenderSuppliesRaw[i] != null ? BigInt(lenderSuppliesRaw[i]) : 0n;
    const assetsPerShareRaw =
      assetsPerShareOut[i] != null ? BigInt(assetsPerShareOut[i]) : null;

    const supplyCapUsd =
      depositLimit > 0n && depositLimit < MAX_UINT256
        ? toUnits(depositLimit, borrowMeta.decimals) * borrowPrice
        : undefined;
    const pricePerShare =
      lenderTotalSupply > 0n && assetsPerShareRaw != null
        ? toUnits(assetsPerShareRaw, borrowMeta.decimals)
        : undefined;

    // Consistent simple linear annual rates matching trove_manager.vy & StrategyAprOracle.sol
    const netLendAprWad =
      lenderDepositsRaw > 0n && perfFeeBps <= MAX_BPS
        ? (m.totalWeightedDebt * WAD * (MAX_BPS - perfFeeBps)) /
          (lenderDepositsRaw * m.prec * MAX_BPS)
        : 0n;
    const apyBase = Number(netLendAprWad) / 1e16;

    const borrowAprWad =
      syncedTotalDebt > 0n
        ? (m.totalWeightedDebt * WAD) / (syncedTotalDebt * m.prec)
        : 0n;
    const apyBaseBorrow = Number(borrowAprWad) / 1e16;

    const ltv = Math.min(
      1,
      Number((m.prec * LTV_SCALE) / m.mcr) / Number(LTV_SCALE)
    );

    if (lenderDepositsRaw > 0n) {
      pools.push({
        pool: `${m.lender}-${CHAIN}`,
        chain,
        project: PROJECT,
        symbol: borrowMeta.symbol,
        token: m.lender,
        tvlUsd: availableBorrowUsd,
        apyBase,
        totalSupplyUsd: lenderTotalSupplyUsd,
        totalBorrowUsd,
        ...(supplyCapUsd !== undefined && { supplyCapUsd }),
        ...(pricePerShare !== undefined && { pricePerShare }),
        ...(isFrozen && { frozen: true }),
        underlyingTokens: [m.borrowToken],
        poolMeta: `${collMeta.symbol} collateral`,
        url: `${BASE_URL}/borrow/${m.troveManager}/info`,
      });
    }

    if (m.collBal > 0n && Number.isFinite(collPrice) && collPrice > 0) {
      const totalCollUsd = toUnits(m.collBal, collMeta.decimals) * collPrice;
      pools.push({
        pool: `${m.troveManager}-${CHAIN}`,
        chain,
        project: PROJECT,
        symbol: collMeta.symbol,
        token: null,
        tvlUsd: totalCollUsd,
        apyBase: 0,
        apyBaseBorrow,
        totalSupplyUsd: totalCollUsd,
        totalBorrowUsd,
        availableBorrowUsd,
        ltv,
        mintedCoin: borrowMeta.symbol,
        borrowToken: m.borrowToken,
        borrowable: ltv > 0,
        borrowMarketOnly: true,
        underlyingTokens: [m.collToken],
        poolMeta: `${borrowMeta.symbol} borrow`,
        url: `${BASE_URL}/borrow/${m.troveManager}/borrow`,
      });
    }
  }

  return pools.filter(utils.keepFinite);
};

module.exports = {
  protocolId: '7889',
  timetravel: false,
  apy,
  url: `${BASE_URL}/borrow`,
};
