
const utils = require('../utils');

const baseUrl = 'https://api.solend.fi';
const configEndpoint = `${baseUrl}/v1/markets/configs`;
const reservesEndpoint = `${baseUrl}/v1/reserves`;

// api formats rates with thousands separators, e.g. "1,079.52"
const parseRate = (value) => Number(String(value).replace(/,/g, ''));

// fully borrowed reserves (bad debt) are unwithdrawable and quote max-curve rates
const isFullyBorrowed = ({ liquidity }) => {
  const available = Number(liquidity.availableAmount);
  const borrowed = Number(liquidity.borrowedAmountWads) / 1e18;
  return borrowed > 0 && available / (available + borrowed) < 0.001;
};

const main = async () => {
  const configResponse = await fetch(`${configEndpoint}?deployment=production`);

  const config = await configResponse.json();

  const reservesConfigs = config.flatMap((market) =>
    market.reserves.map((reserve) => ({
      ...reserve,
      marketName: market.name,
      isPrimary: market.isPrimary,
    }))
  );

  // note(slasher): seems like the solend team has made changes to the reserveEndpoint, splitting up requests
  const tokenIds = reservesConfigs.map((reserve) => reserve.address);
  const reserves = [];
  const maxIds = 50;
  for (let i = 0; i < tokenIds.length; i += maxIds) {
    const tokens = tokenIds.slice(i, i + maxIds).join(',');
    const reservesResponse = await fetch(`${reservesEndpoint}?ids=${tokens}`);
    const res = (await reservesResponse.json()).results;

    if (res === undefined) continue;
    reserves.push(res);
  }

  // match by address: a failed batch must not shift data onto other pools
  const configsByAddress = new Map(
    reservesConfigs.map((reserve) => [reserve.address, reserve])
  );
  const knownRows = reserves
    .flat()
    .filter((reserveData) => configsByAddress.has(reserveData.reserve.address))
    .filter((reserveData) => !isFullyBorrowed(reserveData.reserve));

  // outside the main market the pool creator picks token and oracle, so a made up
  // token can carry any price: only keep tokens that have a market price
  const priceKey = ({ reserve }) => `solana:${reserve.liquidity.mintPubkey}`;
  const prices = await utils.getPriceApiCoins(
    [...new Set(knownRows.map(priceKey))],
    { strict: true }
  );
  const reserveRows = knownRows.filter(
    (row) =>
      configsByAddress.get(row.reserve.address).isPrimary ||
      prices[priceKey(row)]?.price > 0
  );

  return reserveRows.map((reserveData) => {
    const reserveConfig = configsByAddress.get(reserveData.reserve.address);
    const liquidity = reserveData.reserve.liquidity;
    const collateral = reserveData.reserve.collateral;
    const apyBase = parseRate(reserveData.rates.supplyInterest);
    const apyBaseBorrow = parseRate(reserveData.rates.borrowInterest);
    const apyReward = reserveData.rewards.reduce(
      (acc, reward) =>
        reward.side === 'supply' ? (parseRate(reward.apy) || 0) + acc : acc,
      0
    );
    const apyRewardBorrow = reserveData.rewards.reduce(
      (acc, reward) =>
        reward.side === 'borrow' ? (parseRate(reward.apy) || 0) + acc : acc,
      0
    );

    const rewardTokens = reserveData.rewards
      .filter((r) => r.side == 'supply')
      .map((r) =>
        r?.rewardMint === 'SLND_OPTION'
          ? 'SLNDpmoWTVADgEdndyvWzroNL7zSi1dF9PC3xHGtPwp'
          : r?.rewardMint
      );
    const secondaryString =
      reserveConfig.marketName.charAt(0).toUpperCase() +
      reserveConfig.marketName.slice(1) +
      ' Pool';

    // reserve oracles only refresh on use, so the reserve's own price is a fallback
    const price =
      prices[priceKey(reserveData)]?.price || liquidity.marketPrice / 10 ** 18;

    // available liquidity
    const tvlUsd =
      (Number(liquidity.availableAmount) / 10 ** liquidity.mintDecimals) *
      price;

    // total borrow
    const totalBorrowUsd =
      (Number(liquidity.borrowedAmountWads / 1e18) /
        10 ** liquidity.mintDecimals) *
      price;

    const totalSupplyUsd = tvlUsd + totalBorrowUsd;
    const borrowLimitUsd =
      (Number(reserveData.reserve.config.borrowLimit) /
        10 ** liquidity.mintDecimals) *
      price;
    const availableBorrowUsd = borrowLimitUsd
      ? Math.max(Math.min(tvlUsd, borrowLimitUsd - totalBorrowUsd), 0)
      : 0;

    return {
      pool: reserveConfig.address,
      chain: utils.formatChain('solana'),
      project: 'save',
      symbol: `${reserveConfig.liquidityToken.symbol}`,
      poolMeta: secondaryString,
      routeGroupKey: reserveData.reserve.lendingMarket,
      tvlUsd,
      apyBase,
      apyReward,
      rewardTokens: apyReward > 0 ? rewardTokens : [],
      underlyingTokens: [reserveData.reserve.liquidity.mintPubkey],
      totalSupplyUsd,
      totalBorrowUsd,
      availableBorrowUsd,
      apyBaseBorrow,
      borrowToken: reserveData.reserve.liquidity.mintPubkey,
      apyRewardBorrow: apyRewardBorrow > 0 ? apyRewardBorrow : null,
      ltv: reserveData.reserve.config.loanToValueRatio / 100,
      borrowable: borrowLimitUsd > 0,
    };
  });
};

module.exports = {
  protocolId: '458',
  timetravel: false,
  apy: main,
  url: 'https://save.finance/',
};
