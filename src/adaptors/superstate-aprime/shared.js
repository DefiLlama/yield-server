const sdk = require('@defillama/sdk');
const utils = require('../utils');

const DAY = 86400000;

// Growth of the NAV up to the newest one, from the last one published at least
// `days` days before it. The API repeats a NAV on days without a new one, so dates
// are those of the NAV itself.
const navGrowth = (history, days, maxAgeDays, now = Date.now()) => {
  const navs = history
    .map((item) => ({
      time: Date.parse(item.source_nav_date),
      nav: Number(item.nav_price),
    }))
    .sort((a, b) => b.time - a.time);
  const last = navs[0];
  if (!last || now - last.time > maxAgeDays * DAY)
    throw new Error(`no NAV in the last ${maxAgeDays} days`);
  const start = navs.find(({ time }) => last.time - time >= days * DAY);
  if (!start) throw new Error(`no NAV ${days} days before the last one`);

  const years = (last.time - start.time) / (365 * DAY);
  return {
    nav: last.nav,
    apyBase: ((last.nav / start.nav) ** (1 / years) - 1) * 100,
  };
};

const getSupply = async (chain, token) => {
  if (chain === 'solana') return utils.getTotalSupply(token);
  const [supply, decimals] = await Promise.all([
    sdk.api.erc20.totalSupply({ target: token, chain }),
    sdk.api.erc20.decimals(token, chain),
  ]);
  return supply.output / 10 ** decimals.output;
};

// tokens: { chain: address } of one share class
const getSuperstatePools = async ({
  project,
  symbol,
  fundId,
  tokens,
  days,
  maxAgeDays,
}) => {
  const { items } = await utils.getData(
    `https://api.superstate.com/v3/funds/${fundId}/nav-history?limit=200`
  );
  const { nav, apyBase } = navGrowth(items, days, maxAgeDays);

  const results = await Promise.allSettled(
    Object.entries(tokens).map(async ([chain, token]) => ({
      pool: `${token}-${chain}`,
      chain: utils.formatChain(chain),
      project,
      symbol,
      token,
      tvlUsd: (await getSupply(chain, token)) * nav,
      apyBase,
      underlyingTokens: [token],
    }))
  );
  const failed = results.filter(({ status }) => status === 'rejected');
  failed.forEach(({ reason }) =>
    console.error(`${project}: a chain is skipped: ${reason.message}`)
  );
  if (failed.length === results.length)
    throw new Error(`${project}: no supply could be read`);

  return results
    .filter(({ status }) => status === 'fulfilled')
    .map(({ value }) => value)
    .filter((p) => p.tvlUsd >= utils.MIN_TVL_USD && utils.keepFinite(p));
};

module.exports = { getSuperstatePools, navGrowth };
