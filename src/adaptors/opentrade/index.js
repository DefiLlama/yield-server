const sdk = require('@defillama/sdk');
const utils = require('../utils');

const project = 'opentrade';

// Pool discovery mirrors DefiLlama-Adapters projects/opentrade: every pool is
// created by a factory (PoolCreated), plus two Avalanche pools that predate it.
const FACTORY = {
  ethereum: [
    { address: '0x0a3b7bb45ac8e267Cc4E4b2CbDB52B967d82dF18', fromBlock: 22125605 },
    { address: '0x61424410C0BB1C580ed6363FE9405d9e84FA0578', fromBlock: 19329359 },
    { address: '0xc472d3a47719DE5F9d808CA91d7B70BD2138bCAa', fromBlock: 18667715 },
  ],
  avax: [
    { address: '0x4D3b32Bb456A6E387682F6CD37FacefE9A219d0c', fromBlock: 59429843 },
  ],
  plume_mainnet: [
    { address: '0xA9cC3Bcf7C22895dA2A7c32a99276D734840D8d3', fromBlock: 1684555 },
  ],
};

const PRE_FACTORY_POOLS = {
  avax: [
    '0xad6605f4987031fd2d6d6816be53eb7c5b764bf7', // XTBT
    '0xbfdef5e389bb403426337081ecd1d05bc5193203', // XEVT
  ],
};

// Test pools and empty pools that fail on totalAssets()
const BLACKLIST = {
  avax: [
    '0xf5fd160c5037568d38969c0cf4be05f36a3f7560',
    '0x9a57a503e8e72ea240b47491598d7d6a27fb4dbc',
    '0x3c1c7bc69ffcab2cc1ce687764b66ba35d632b7e',
    '0xcc2716d82cb4916417f5e3922573245639088592',
    '0x5e11edd61e79b1471179ef6f67d9587455377273',
    '0xcdc7859f0486be52af0e9959443e735a578b8131',
  ],
  plume_mainnet: [
    '0x73de0dde768cbb92683c48c670f3a11057e51dac',
    '0xf1f5b68833abebbfd5a559977b5b91a110286012',
  ],
};

// Sierra's reserve wallets. The sierra-protocol adapter counts what they hold here as SIERRA,
// so it is left out of these pools. Not on Plume: SIERRA has no pool there, and what the wallets
// hold there does not back the other two.
const SIERRA_WALLETS = [
  '0x2071D1689D85De2b49004D257f99802A25BF4fe7',
  '0xf1F925D1F6b36bC9344d6Afe39DC1637b778dE41',
  '0xBC7C0b1b9C61f35068561077FbaA163707128597',
];

const convertToAssetsAbi =
  'function convertToAssets(uint256) view returns (uint256)';

// 30 days for apyBase: some pools mark their share price down for a few days
// (xSOLY on Ethereum reads negative over 7 days while its 30-day rate is ~5%),
// so the short window alone would misstate them.
// Interest compounds daily into principal, so the window is compounded.
const compoundedApy = (now, prior, days) =>
  now && prior && Number(prior) > 0
    ? ((Number(now) / Number(prior)) ** (365 / days) - 1) * 100
    : null;

const discoverPools = async (chain) => {
  const head = await sdk.api.util.getLatestBlock(chain);
  const found = new Set(PRE_FACTORY_POOLS[chain] ?? []);
  for (const { address, fromBlock } of FACTORY[chain]) {
    const logs = await sdk.getEventLogs({
      chain,
      target: address,
      eventAbi: 'event PoolCreated(address indexed addr)',
      fromBlock,
      toBlock: head.number,
    });
    logs.forEach((l) => found.add(l.args.addr.toLowerCase()));
  }
  const blacklist = BLACKLIST[chain] ?? [];
  return [...found].filter((p) => !blacklist.includes(p));
};

const chainPools = async (chain) => {
  const pools = await discoverPools(chain);
  if (!pools.length) return [];

  const now = Math.floor(Date.now() / 1000);
  // the 30d block is required (apyBase); the 7d one is optional (apyBase7d)
  const [block7d, block30d] = await Promise.all([
    utils
      .getPriceApiData(`/block/${chain}/${now - 86400 * 7}`)
      .then((r) => r.height)
      .catch(() => null),
    utils
      .getPriceApiData(`/block/${chain}/${now - 86400 * 30}`)
      .then((r) => r.height),
  ]);

  const mc = async (abi, calls, block) =>
    (
      await sdk.api.abi.multiCall({ chain, abi, calls, block, permitFailure: true })
    ).output.map((o) => o.output);
  const plain = pools.map((target) => ({ target }));

  const sierraWallets = chain === 'plume_mainnet' ? [] : SIERRA_WALLETS;
  // one block for the total and for what Sierra holds of it
  const { number: block } = await sdk.api.util.getLatestBlock(chain);
  const [symbols, decimals, assets, totalAssets, ...sierraShares] = await Promise.all([
    mc('erc20:symbol', plain),
    mc('erc20:decimals', plain),
    mc('address:liquidityAssetAddr', plain),
    mc('uint256:totalAssets', plain, block),
    ...sierraWallets.map((wallet) =>
      mc('erc20:balanceOf', pools.map((target) => ({ target, params: [wallet] })), block)
    ),
  ]);

  // null when a wallet could not be read: the pool is then skipped, not counted twice
  const sierraHeld = pools.map((_, i) =>
    sierraShares.some((shares) => shares[i] == null)
      ? null
      : sierraShares.reduce((sum, shares) => sum + BigInt(shares[i]), 0n)
  );
  const sierraAssets = await mc(
    convertToAssetsAbi,
    pools.map((target, i) => ({ target, params: [(sierraHeld[i] ?? 0n).toString()] })),
    block
  );

  const oneShare = pools.map((target, i) => ({
    target,
    params: [(10n ** BigInt(decimals[i] ?? 0)).toString()],
  }));
  const [rateNow, rate7d, rate30d, assetDecimals, assetSymbols] = await Promise.all([
    mc(convertToAssetsAbi, oneShare),
    block7d ? mc(convertToAssetsAbi, oneShare, block7d) : pools.map(() => null),
    mc(convertToAssetsAbi, oneShare, block30d),
    mc(
      'erc20:decimals',
      assets.map((target) => ({ target }))
    ),
    mc(
      'erc20:symbol',
      assets.map((target) => ({ target }))
    ),
  ]);

  const { pricesByAddress: prices } = await utils.getPrices(
    [...new Set(assets.filter(Boolean))],
    chain
  );

  return pools
    .map((pool, i) => {
      const asset = assets[i];
      const price = prices[asset?.toLowerCase()];
      if (
        !asset ||
        !price ||
        !totalAssets[i] ||
        sierraHeld[i] === null ||
        (sierraHeld[i] > 0n && sierraAssets[i] == null) ||
        assetDecimals[i] == null ||
        !assetSymbols[i]
      )
        return null;

      const apyBase = compoundedApy(rateNow[i], rate30d[i], 30);
      if (apyBase === null) return null; // younger than 30 days

      return {
        pool: `${pool}-${chain}`.toLowerCase(),
        chain: utils.formatChain(chain),
        project,
        symbol: assetSymbols[i],
        poolMeta: symbols[i],
        tvlUsd:
          (Number(BigInt(totalAssets[i]) - BigInt(sierraAssets[i] ?? 0)) /
            10 ** Number(assetDecimals[i])) *
          price,
        apyBase,
        apyBase7d: compoundedApy(rateNow[i], rate7d[i], 7) ?? undefined,
        // assets one share redeems for, in the asset's own units
        pricePerShare: Number(rateNow[i]) / 10 ** Number(assetDecimals[i]),
        underlyingTokens: [asset],
        url: 'https://www.opentrade.io',
      };
    })
    .filter(Boolean);
};

const apy = async () => {
  const results = await Promise.allSettled(
    Object.keys(FACTORY).map(chainPools)
  );
  results.forEach((r, i) => {
    if (r.status === 'rejected')
      console.log(`opentrade: ${Object.keys(FACTORY)[i]} failed`, r.reason?.message);
  });
  return results
    .filter((r) => r.status === 'fulfilled')
    .flatMap((r) => r.value)
    .filter((p) => p.tvlUsd > 0 && utils.keepFinite(p));
};

module.exports = {
  protocolId: '5471',
  timetravel: false,
  apy,
  url: 'https://www.opentrade.io',
};
