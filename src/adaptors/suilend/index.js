const BigNumber = require('bignumber.js');
const utils = require('../utils');

// The markets the Suilend app lists (@suilend/sdk LENDING_MARKETS_CUSTOM_ORDER); anyone can add a market to the registry.
// slug: the market's part of the reserve page url, suilend.fi/lend/<slug>/<symbol>
const MARKETS = {
  '0x84030d26d85eaa7035084a057f2f11f701b7e2e4eda87551becbc7c97505ece1': {
    slug: 'main-pool',
    poolMeta: null,
  },
  '0x2d7a85c0ad7c4d3c9c89a3785e32aa8d83ef3034148f49ce2d7c441bbba227be': {
    slug: 'bitwise',
    poolMeta: 'Bitwise market',
  },
  '0x74d92cb095b618f344486f77bcce87fbffc0fe0b46584bb1828bb291a222dda8': {
    slug: 'ember-market',
    poolMeta: 'Ember market',
  },
  '0x13ec4438ef30dce971edde6e542b82c17a87fc2afeeee4be383b49f66d97a73b': {
    slug: 'securitize',
    poolMeta: 'Securitize market',
  },
  '0x8a8d8e138a28de1c637d0b0955e621b017da7010de388db5a18493eca99c5e82': {
    slug: 'matrixdock-gold',
    poolMeta: 'Matrixdock market',
  },
};

// The app names these coins differently from their own symbol, and its reserve page url uses the app's name.
const APP_SYMBOLS = {
  '5d4b302506645c37ff133b98c4b50a5ae14841659738d6d733d59d0d217a93bf::coin::COIN':
    'wUSDC',
  'c060006111016b8a020ad5b33834984a437aaa7d3c74c18e09a95d48aceab08c::coin::COIN':
    'wUSDT',
  '375f70cf2ae4c00bf37117d0c85a2c71545e6ee05c4a5c7d282cd66a4504b068::usdt::USDT':
    'suiUSDT',
  'd0e89b2af5e4910726fbcd8b8dd37bb79b29e5f83f7491bca830e94f7f226d29::eth::ETH':
    'suiETH',
  'aafb102dd0902f5055cadecd687fb5b71ca82ef0e0285d90afde828ec58ca96b::btc::BTC':
    'suiWBTC',
  '9d297676e7a4b771ab023291377b2adfaa4938fb9080b8d12430e4b108b836a9::xaum::XAUM':
    'XAUm',
  'e68fad47384e18cd79040cb8d72b7f64d267eebb73a0b8d54711aa860570f404::upsui::UPSUI':
    'upSUI',
  '44f838219cf67b058f3b37907b655f226153c18e33dfcd0da559a844fea9b1c1::usdsui::USDSUI':
    'USDsui',
};

const WAD = new BigNumber(10).pow(18);
const SECONDS_PER_YEAR = 365 * 24 * 60 * 60;
const MS_PER_YEAR = SECONDS_PER_YEAR * 1000;
const MIN_AVAILABLE_AMOUNT = 100; // reserve.move

// Borrow APR from the reserve's piecewise-linear curve (utils in %, aprs in bps), as reserve_config::calculate_apr.
const borrowApr = (config, util) => {
  const utilsPct = [...Buffer.from(config.interest_rate_utils, 'base64')];
  const aprs = config.interest_rate_aprs.map((a) => new BigNumber(a).div(1e4));
  const u = util.times(100);
  for (let i = 1; i < utilsPct.length; i++) {
    if (u.gte(utilsPct[i - 1]) && u.lte(utilsPct[i])) {
      const weight = u
        .minus(utilsPct[i - 1])
        .div(utilsPct[i] - utilsPct[i - 1]);
      return aprs[i - 1].plus(weight.times(aprs[i].minus(aprs[i - 1])));
    }
  }
  return aprs[aprs.length - 1];
};

// Interest compounds every second (reserve::compound_interest).
const toApyPct = (apr) =>
  utils.aprToApy(apr.times(100).toNumber(), SECONDS_PER_YEAR);

const coinKey = (coinType) => `sui:0x${coinType}`;

// Reward APR % of one side: each active, priced reward over the USD value of that side's reward shares.
const rewardApr = (manager, shareUsd, prices, nowMs) => {
  const sharesUsd = new BigNumber(manager.total_shares).times(shareUsd);
  if (!sharesUsd.gt(0)) return { apr: 0, tokens: [] };
  let apr = new BigNumber(0);
  const tokens = new Set();
  for (const reward of manager.pool_rewards) {
    if (!reward) continue;
    const start = Number(reward.start_time_ms);
    const end = Number(reward.end_time_ms);
    if (nowMs < start || nowMs >= end) continue;
    const price = prices[coinKey(reward.coin_type)];
    if (!price?.price || price.decimals === undefined) continue;
    const perYearUsd = new BigNumber(reward.total_rewards)
      .div(new BigNumber(10).pow(price.decimals))
      .times(MS_PER_YEAR / (end - start))
      .times(price.price);
    apr = apr.plus(perYearUsd.div(sharesUsd));
    tokens.add(`0x${reward.coin_type}`);
  }
  return { apr: apr.times(100).toNumber(), tokens: [...tokens] };
};

const apy = async () => {
  const ids = Object.keys(MARKETS);
  const markets = await utils.suiObjectFields(ids);
  const reserves = markets.flatMap((market, i) => {
    if (!market) {
      console.log(`suilend: market ${ids[i]} not returned, skipped`);
      return [];
    }
    return market.reserves.map((reserve) => ({ ...reserve, marketId: ids[i] }));
  });

  const keys = new Set();
  reserves.forEach((r) => {
    keys.add(coinKey(r.coin_type));
    for (const m of [
      r.deposits_pool_reward_manager,
      r.borrows_pool_reward_manager,
    ])
      m.pool_rewards.forEach((x) => x && keys.add(coinKey(x.coin_type)));
  });
  const prices = await utils.getPriceApiCoins([...keys]);
  const nowMs = Date.now();

  return reserves
    .map((r) => {
      const price = prices[coinKey(r.coin_type)];
      if (!price?.price) return null;
      const config = r.config.element;
      const scale = new BigNumber(10).pow(r.mint_decimals);

      const available = new BigNumber(r.available_amount);
      const borrowed = new BigNumber(r.borrowed_amount.value).div(WAD);
      const spreadFees = new BigNumber(r.unclaimed_spread_fees.value).div(WAD);
      // reserve::total_supply and calculate_utilization_rate both leave out the unclaimed spread fees
      const supplied = available.plus(borrowed).minus(spreadFees);
      const util = supplied.gt(0) ? borrowed.div(supplied) : new BigNumber(0);

      const bApr = borrowApr(config, util);
      const sApr = bApr
        .times(util)
        .times(
          new BigNumber(1).minus(new BigNumber(config.spread_fee_bps).div(1e4))
        );

      const toUsd = (amount) => amount.div(scale).times(price.price).toNumber();
      const ctokenRatio = new BigNumber(r.ctoken_supply).gt(0)
        ? supplied.div(r.ctoken_supply)
        : new BigNumber(1);
      const cumulativeBorrowRate = new BigNumber(
        r.cumulative_borrow_rate.value
      ).div(WAD);
      // deposit reward shares are cTokens, borrow reward shares are debt / cumulative borrow rate (obligation.move)
      const depositRewards = rewardApr(
        r.deposits_pool_reward_manager,
        ctokenRatio.div(scale).times(price.price),
        prices,
        nowMs
      );
      const borrowRewards = rewardApr(
        r.borrows_pool_reward_manager,
        cumulativeBorrowRate.div(scale).times(price.price),
        prices,
        nowMs
      );

      const rewardTokens = [
        ...new Set([...depositRewards.tokens, ...borrowRewards.tokens]),
      ];

      // as reserve::max_borrow_amount: unclaimed fees stay borrowable, MIN_AVAILABLE_AMOUNT does not
      const borrowRoom = BigNumber.min(
        available.minus(MIN_AVAILABLE_AMOUNT),
        new BigNumber(config.borrow_limit).minus(borrowed)
      );
      // borrow_liquidity checks these limits on the amount plus the borrow fee
      const borrowRoomUsd =
        Math.min(
          Math.max(toUsd(borrowRoom), 0),
          Math.max(Number(config.borrow_limit_usd) - toUsd(borrowed), 0)
        ) /
        (1 + Number(config.borrow_fee_bps) / 1e4);
      const supplyCapUsd = Math.min(
        toUsd(new BigNumber(config.deposit_limit)),
        Number(config.deposit_limit_usd)
      );
      const symbol = price.symbol ?? r.coin_type.split('::').pop();
      const market = MARKETS[r.marketId];

      return {
        pool: `${r.id}-sui`,
        chain: utils.formatChain('sui'),
        project: 'suilend',
        symbol,
        tvlUsd: toUsd(available.minus(spreadFees)),
        apyBase: toApyPct(sApr),
        apyReward: depositRewards.apr || null,
        ...(rewardTokens.length && { rewardTokens }),
        underlyingTokens: [`0x${r.coin_type}`],
        ...(market.poolMeta && { poolMeta: market.poolMeta }),
        url: `https://suilend.fi/lend/${market.slug}/${
          APP_SYMBOLS[r.coin_type] ?? symbol
        }`,
        token: null,
        apyBaseBorrow: toApyPct(bApr),
        apyRewardBorrow: borrowRewards.apr || null,
        borrowToken: `0x${r.coin_type}`,
        totalSupplyUsd: toUsd(supplied),
        totalBorrowUsd: toUsd(borrowed),
        ...(supplyCapUsd > 0 && { supplyCapUsd }),
        availableBorrowUsd: borrowRoomUsd,
        ltv: config.open_ltv_pct / 100,
        borrowable:
          Number(config.borrow_limit) > 0 &&
          Number(config.borrow_limit_usd) > 0,
        // deposits must leave total supply within deposit_limit (reserve::deposit_liquidity_and_mint_ctokens)
        frozen: supplyCapUsd <= 0,
      };
    })
    .filter((p) => p && utils.keepFinite(p));
};

module.exports = {
  protocolId: '4274',
  timetravel: false,
  apy,
  url: 'https://suilend.fi/',
};
