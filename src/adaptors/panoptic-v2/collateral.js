const sdk = require('@defillama/sdk');
const BigNumber = require('bignumber.js');
const { units } = require('./model');

const daySeconds = 86_400;
const yearSeconds = 365 * daySeconds;

function trackersOf(markets) {
  const unique = new Map();
  for (const market of markets) {
    for (const collateral of [market.collateral0, market.collateral1]) {
      unique.set(collateral.id, { market, ...collateral });
    }
  }
  return [...unique.values()];
}

async function readShares(chain, block, calls) {
  const api = new sdk.ChainApi({ chain, block });
  const [assets, supply] = await Promise.all([
    api.multiCall({ abi: 'uint256:totalAssets', calls, permitFailure: true }),
    api.multiCall({ abi: 'erc20:totalSupply', calls, permitFailure: true }),
  ]);
  return calls.map((_, index) => ({
    assets: assets[index] == null ? undefined : new BigNumber(assets[index]),
    supply: supply[index] == null ? undefined : new BigNumber(supply[index]),
  }));
}

function depositApy(now, before, elapsed) {
  if (!now.assets || !now.supply || !before.assets || !before.supply)
    return undefined;
  // A tracker begins with one virtual asset even before it receives a deposit.
  if (
    now.assets.lte(1) ||
    before.assets.lte(1) ||
    now.supply.lte(0) ||
    before.supply.lte(0)
  )
    return undefined;
  const oldBacking = before.assets.times(now.supply);
  const appreciation = now.assets
    .times(before.supply)
    .minus(oldBacking)
    .div(oldBacking)
    .toNumber();
  const percent =
    Math.expm1((Math.log1p(appreciation) * yearSeconds) / elapsed) * 100;
  return Number.isFinite(percent) ? percent : undefined;
}

async function collateralYields(config, markets, prices, marketUrl) {
  const trackers = trackersOf(markets);
  if (!trackers.length) return [];
  const skip = (tracker, reason) => ({
    market: tracker.market.id,
    tracker: tracker.id,
    symbol: tracker.token.symbol,
    skipped: reason,
  });
  let current = [];
  let previous = new Map();
  let elapsed;
  try {
    const end = await sdk.blocks.getBlock(config.slug);
    current = await readShares(
      config.slug,
      end.block,
      trackers.map(({ id }) => id)
    );
    const funded = trackers.filter((_, index) => current[index].assets?.gt(1));
    if (funded.length) {
      const start = await sdk.blocks.getBlock(
        config.slug,
        end.timestamp - daySeconds
      );
      elapsed = end.timestamp - start.timestamp;
      if (Math.abs(elapsed - daySeconds) <= 300) {
        const calls = funded.map(({ id }) => id);
        const history = await readShares(config.slug, start.block, calls);
        previous = new Map(funded.map(({ id }, index) => [id, history[index]]));
      }
    }
  } catch (error) {
    console.warn(`${config.name} collateral history: ${error.message}`);
  }

  return trackers.map((tracker, index) => {
    const { market, token } = tracker;
    const now = current[index];
    if (!now?.assets || !now.supply)
      return skip(tracker, 'current tracker state unavailable');
    if (now.assets.lte(1)) return skip(tracker, 'tracker has no deposits');
    const before = previous.get(tracker.id);
    if (!before?.assets || !before.supply)
      return skip(tracker, '24h tracker state unavailable');
    if (before.assets.lte(1))
      return skip(tracker, 'tracker lacked deposits for the full 24h');
    const apyBase = depositApy(now, before, elapsed);
    const price = prices[`${config.slug}:${token.id}`]?.price;
    const tvlUsd = units(now.assets.toFixed(0), Number(token.decimals)) * price;
    if (
      apyBase === undefined ||
      !(price > 0) ||
      !Number.isFinite(tvlUsd) ||
      !(tvlUsd > 0)
    )
      return skip(tracker, 'missing 24h deposit APY or tracker price');

    const pair = `${market.underlyingPool.token0.symbol}-${market.underlyingPool.token1.symbol}`;
    return {
      pool: `${tracker.id}-${config.slug}`,
      project: 'panoptic-v2',
      chain: config.name,
      symbol: token.symbol,
      poolMeta: `Collateral Tracker · ${pair} · 24h deposit APY`,
      token: tracker.id,
      underlyingTokens: [token.id],
      tvlUsd,
      apyBase,
      url: marketUrl(config, market),
    };
  });
}

module.exports = { collateralYields };
