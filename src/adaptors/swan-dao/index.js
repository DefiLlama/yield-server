const sdk = require('@defillama/sdk');
const { getPriceApiData } = require('../utils');

// SwanDAO's swanUSD: an isolated CDP stablecoin instance on Monolith.
// Borrow pool: deposit wstETH into the Lender, mint swanUSD (variable rate; a
// redeemable 0%-rate mode also exists, the variable rate is reported here as
// the non-redeemable default). Earn pool: sSwanUSD, the ERC-4626 staking
// vault whose share price appreciates from borrow interest.
const LENDER = '0x4ed5c72816abc1b67ac31ddabe31cff4a8c56a15';
const SWANUSD = '0x9bf2b2f57a2968a0e81546ed50cbbbb7c9d6e05e';
const SSWANUSD = '0xfa80c7349cc2357c42a64c2954b24b1a61c29435';
const WSTETH = '0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0';
const DAY_IN_SECONDS = 24 * 60 * 60;
const WAD = 1e18;

const ABIS = {
  balanceOf: {
    inputs: [{ internalType: 'address', name: 'account', type: 'address' }],
    name: 'balanceOf',
    outputs: [{ internalType: 'uint256', name: '', type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
  totalPaidDebt: {
    inputs: [],
    name: 'totalPaidDebt',
    outputs: [{ internalType: 'uint256', name: '', type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
  totalFreeDebt: {
    inputs: [],
    name: 'totalFreeDebt',
    outputs: [{ internalType: 'uint256', name: '', type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
  lastBorrowRateMantissa: {
    inputs: [],
    name: 'lastBorrowRateMantissa',
    outputs: [{ internalType: 'uint88', name: '', type: 'uint88' }],
    stateMutability: 'view',
    type: 'function',
  },
  collateralFactor: {
    inputs: [],
    name: 'collateralFactor',
    outputs: [{ internalType: 'uint256', name: '', type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
  getCollateralPrice: {
    inputs: [],
    name: 'getCollateralPrice',
    outputs: [
      { internalType: 'uint256', name: 'price', type: 'uint256' },
      { internalType: 'bool', name: 'reduceOnly', type: 'bool' },
      { internalType: 'bool', name: 'allowLiquidations', type: 'bool' },
    ],
    stateMutability: 'view',
    type: 'function',
  },
  totalAssets: {
    inputs: [],
    name: 'totalAssets',
    outputs: [{ internalType: 'uint256', name: '', type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
  convertToAssets: {
    inputs: [{ internalType: 'uint256', name: 'shares', type: 'uint256' }],
    name: 'convertToAssets',
    outputs: [{ internalType: 'uint256', name: '', type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
};

const call = async (target, abi, params = [], block) =>
  (
    await sdk.api.abi.call({
      target,
      abi,
      params,
      block,
      chain: 'ethereum',
    })
  ).output;

const getPrices = async (addresses) => {
  const req = addresses
    .map((address) => `ethereum:${address}`)
    .join(',')
    .toLowerCase();
  const prices = (await getPriceApiData(`/prices/current/${req}`)).coins;

  return Object.fromEntries(
    Object.entries(prices).map(([address, priceData]) => [
      address.split(':')[1].toLowerCase(),
      priceData.price,
    ])
  );
};

const main = async () => {
  const latestBlock = await sdk.api.util.getLatestBlock('ethereum');
  const block = latestBlock.number;
  const prices = await getPrices([WSTETH, SWANUSD]);
  const wstethPrice = prices[WSTETH];
  const swanusdPrice = prices[SWANUSD];
  if (!wstethPrice || !swanusdPrice) {
    throw new Error('swan-dao: missing wstETH or swanUSD price from the price API');
  }

  const [
    collateralRaw,
    paidDebtRaw,
    freeDebtRaw,
    rateMantissa,
    cfBps,
    collateralPrice,
  ] = await Promise.all([
    call(WSTETH, ABIS.balanceOf, [LENDER], block),
    call(LENDER, ABIS.totalPaidDebt, [], block),
    call(LENDER, ABIS.totalFreeDebt, [], block),
    call(LENDER, ABIS.lastBorrowRateMantissa, [], block),
    call(LENDER, ABIS.collateralFactor, [], block),
    call(LENDER, ABIS.getCollateralPrice, [], block),
  ]);

  const totalCollUsd = (collateralRaw / WAD) * wstethPrice;
  // totalPaidDebt is accrued as of the last accrual; unaccrued interest since
  // then is omitted on purpose (getPendingInterest() returns only the vault's
  // post-fee allocation, not gross borrower interest).
  const totalDebt = (Number(paidDebtRaw) + Number(freeDebtRaw)) / WAD;
  const totalDebtUsd = totalDebt * swanusdPrice;
  const ltv = cfBps / 10000;
  // lastBorrowRateMantissa is the APR scaled by 1e18; the protocol also
  // offers a redeemable 0%-interest mode, so this is the upper bound.
  const borrowApy = rateMantissa / 1e16;
  const reduceOnly = collateralPrice.reduceOnly ?? collateralPrice[1];
  // Capacity mirrors the Lender's solvency check: collateral at the oracle
  // price (normalized to 36 - collateralDecimals, i.e. 18 for wstETH) times
  // the collateral factor, minus nominal swanUSD debt, then valued in USD.
  const oraclePrice = Number(collateralPrice.price ?? collateralPrice[0]) / WAD;
  const oracleCollUsd = (collateralRaw / WAD) * oraclePrice;
  const availableBorrowUsd =
    Math.max(oracleCollUsd * ltv - totalDebt, 0) * swanusdPrice;

  const borrowPool = {
    pool: `${LENDER}-ethereum`,
    chain: 'Ethereum',
    project: 'swan-dao',
    symbol: 'WSTETH',
    token: null,
    apy: 0,
    tvlUsd: totalCollUsd,
    apyBaseBorrow: borrowApy,
    totalSupplyUsd: totalCollUsd,
    totalBorrowUsd: totalDebtUsd,
    availableBorrowUsd,
    ltv,
    mintedCoin: 'SWANUSD',
    borrowToken: SWANUSD,
    borrowable: !reduceOnly,
    underlyingTokens: [WSTETH],
    poolMeta:
      'Isolated wstETH market minting swanUSD; borrowers can elect a 0% redeemable mode instead of the variable rate',
    url: 'https://app.monolith.market/1/coin/2',
  };

  // sSwanUSD earn vault: annualize the share-price growth over the past 24h.
  const startBlock = await sdk.api.util.lookupBlock(
    latestBlock.timestamp - DAY_IN_SECONDS,
    { chain: 'ethereum' }
  );

  const [totalAssetsRaw, rateNowRaw, rateAgoRaw] = await Promise.all([
    call(SSWANUSD, ABIS.totalAssets, [], block),
    call(SSWANUSD, ABIS.convertToAssets, [WAD.toString()], block),
    call(
      SSWANUSD,
      ABIS.convertToAssets,
      [WAD.toString()],
      startBlock.number ?? startBlock.block
    ),
  ]);

  const rateNow = rateNowRaw / WAD;
  const rateAgo = rateAgoRaw / WAD;
  const dailyGrowth = rateAgo > 0 ? rateNow / rateAgo - 1 : 0;
  const vaultApy = (Math.pow(1 + Math.max(dailyGrowth, 0), 365) - 1) * 100;

  const earnPool = {
    pool: `${SSWANUSD}-ethereum`,
    chain: 'Ethereum',
    project: 'swan-dao',
    symbol: 'SWANUSD',
    token: SSWANUSD,
    tvlUsd: (totalAssetsRaw / WAD) * swanusdPrice,
    apyBase: vaultApy,
    pricePerShare: rateNow,
    underlyingTokens: [SWANUSD],
    poolMeta:
      'sSwanUSD, the ERC-4626 staking vault for swanUSD; share price appreciates from borrow interest, no lockups',
    url: 'https://app.monolith.market/1/coin/2',
  };

  return [borrowPool, earnPool];
};

module.exports = {
  protocolId: '9415',
  timetravel: false,
  apy: main,
  url: 'https://app.monolith.market/1/coin/2',
};
