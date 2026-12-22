const sdk = require('@defillama/sdk');
const utils = require('../utils');

// sUSDD is a SavingsDai-style ERC-4626 vault over each chain's own pot; USDD's docs list it on Ethereum and BNB Chain
const CHAINS = {
  ethereum: {
    sUSDD: '0xC5d6A7B61d18AfA11435a889557b068BB9f29930',
    USDD: '0x4f8e5DE400DE08B164E7421B3EE387f461beCD1A',
    url: 'https://app.usdd.io/eth/savings',
  },
  bsc: {
    sUSDD: '0x8bA9dA757d1D66c58b1ae7e2ED6c04087348A82d',
    USDD: '0x45E51bc23D592EB2DBA86da3985299f7895d66Ba',
    url: 'https://app.usdd.io/bsc/savings',
  },
};
const RAY = 10n ** 27n;
const YEAR = 365 * 24 * 60 * 60;
const ONE = '1000000000000000000';

const savingsPool = async (chain, { sUSDD, USDD, url }, price) => {
  const api = new sdk.ChainApi({ chain });
  const pot = await api.call({ target: sUSDD, abi: 'address:pot' });
  const [dsr, totalAssets, assetsPerShare] = await Promise.all([
    api.call({ target: pot, abi: 'uint256:dsr' }),
    api.call({ target: sUSDD, abi: 'uint256:totalAssets' }),
    api.call({
      target: sUSDD,
      abi: 'function convertToAssets(uint256) view returns (uint256)',
      params: [ONE],
    }),
  ]);
  if (!(BigInt(dsr) >= RAY) || !(totalAssets > 0) || !(assetsPerShare > 0))
    throw new Error(`bad read: ${dsr} ${totalAssets} ${assetsPerShare}`);

  return {
    pool: `${sUSDD}-${chain}`.toLowerCase(),
    chain: utils.formatChain(chain),
    project: 'usdd',
    symbol: 'sUSDD',
    // the pot's per-second savings rate (dsr, in ray) compounded over a year; log1p/expm1 keep the digits a plain pow loses
    apyBase:
      Math.expm1(YEAR * Math.log1p(Number(BigInt(dsr) - RAY) / Number(RAY))) *
      100,
    tvlUsd: (totalAssets / 1e18) * price,
    pricePerShare: assetsPerShare / 1e18,
    underlyingTokens: [USDD],
    token: sUSDD,
    // each chain's sUSDD is its own vault with its own pot and share price (not a bridged copy), so each is the intrinsic source for its own token
    isIntrinsicSource: true,
    url,
  };
};

const apy = async () => {
  const key = (chain) => `${chain}:${CHAINS[chain].USDD.toLowerCase()}`;
  const prices = await utils.getPriceApiCoins(Object.keys(CHAINS).map(key));

  const pools = await Promise.all(
    Object.entries(CHAINS).map(([chain, config]) => {
      const price = prices[key(chain)]?.price;
      if (!(price > 0)) {
        console.error(`usdd: no USDD price on ${chain}`);
        return null;
      }
      return savingsPool(chain, config, price).catch((e) => {
        console.error(`usdd: ${chain} failed: ${e.message}`);
        return null;
      });
    })
  );
  return pools.filter(Boolean).filter(utils.keepFinite);
};

module.exports = {
  protocolId: '5898',
  timetravel: false,
  apy,
  url: 'https://app.usdd.io/eth/savings',
};
