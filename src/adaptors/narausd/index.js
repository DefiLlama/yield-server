const sdk = require('@defillama/sdk');
const utils = require('../utils');

const CHAIN = 'ethereum';
const NARAUSD = '0x5C6263904CCFD3Bcf1aAa6e7063dDd29743b3Bb7';
const NARAUSD_PLUS = '0x1aa23CDFC941f6b54251C72012A9Bfa4bF5394D6'; // ERC-4626 vault over NaraUSD

const DAY = 24 * 60 * 60;
// Rewards arrive in batches that vest over hours, so a week evens them out.
const LOOKBACK_DAYS = 7;
const ONE_SHARE = (10n ** 18n).toString();

const call = async (abi, params, block) =>
  (
    await sdk.api.abi.call({
      target: NARAUSD_PLUS,
      abi,
      params,
      block,
      chain: CHAIN,
    })
  ).output;

const apy = async () => {
  // a minute back, so the block for "now" is already indexed
  const now = Math.floor(Date.now() / 1000) - 60;
  const [end, start] = await utils.getBlocksByTime(
    [now, now - LOOKBACK_DAYS * DAY],
    CHAIN
  );

  const priceKey = `${CHAIN}:${NARAUSD}`;
  const [totalAssets, rateNow, rateBefore, cooldown, prices] =
    await Promise.all([
      call('uint256:totalAssets', undefined, end),
      call('function convertToAssets(uint256) view returns (uint256)', ONE_SHARE, end),
      call('function convertToAssets(uint256) view returns (uint256)', ONE_SHARE, start),
      call('uint24:cooldownDuration', undefined, end),
      utils.getPriceApiData(`/prices/current/${priceKey}`),
    ]);

  const pricePerShare = Number(rateNow) / 1e18;
  const growth = Number(rateNow) / Number(rateBefore);

  return [
    {
      pool: `${NARAUSD_PLUS}-${CHAIN}`.toLowerCase(),
      chain: utils.formatChain(CHAIN),
      project: 'narausd',
      symbol: 'NaraUSD+',
      tvlUsd: (Number(totalAssets) / 1e18) * prices.coins[priceKey].price,
      apyBase: (growth ** (365 / LOOKBACK_DAYS) - 1) * 100,
      pricePerShare,
      underlyingTokens: [NARAUSD],
      token: NARAUSD_PLUS,
      poolMeta: `${Number(cooldown) / DAY} days cooldown`,
      isIntrinsicSource: true,
      url: 'https://app.nara.io',
    },
  ];
};

module.exports = {
  protocolId: '8561',
  timetravel: false,
  apy,
  url: 'https://app.nara.io',
};
