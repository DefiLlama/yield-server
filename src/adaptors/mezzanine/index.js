const sdk = require('@defillama/sdk');
const utils = require('../utils');

const CHAIN = 'ethereum';
const VAULTS = [
  '0xbb03549117e38103589774ae1d6338d1b237ffa2',
  '0x0c823d8074b3c5b1bf39a49007c6459ff2b5f24e',
];
const WINDOW_DAYS = 7;
const MZ_DECIMALS = 1e18;

const vaultPools = async (api, api7d, vault) => {
  const [depositAsset, [tranches, , enabled]] = await Promise.all([
    api.call({ target: vault, abi: 'address:usdc' }),
    api.call({
      target: vault,
      abi: 'function getTranches(uint256 start, uint256 count) view returns (address[], uint16[], bool[])',
      params: [0, 100],
    }),
  ]);
  const live = tranches.filter((_, i) => enabled[i]);
  const read = (abi) => api.multiCall({ abi, calls: live });

  const [
    symbols,
    names,
    totalAssets,
    pricePerShare,
    pricePerShare7d,
    exitEpochs,
    prices,
  ] = await Promise.all([
    read('string:symbol'),
    read('string:name'),
    read('uint256:totalAssets'),
    read('uint256:pricePerShare'),
    api7d.multiCall({
      abi: 'uint256:pricePerShare',
      calls: live,
      permitFailure: true,
    }),
    read('uint256:unstakeDelayEpochs'),
    utils.getPriceApiCoins([`${CHAIN}:${depositAsset.toLowerCase()}`]),
  ]);
  const price = prices[`${CHAIN}:${depositAsset.toLowerCase()}`]?.price;
  if (!price) {
    console.error(
      `mezzanine: no price for deposit asset ${depositAsset} of ${vault}`
    );
    return [];
  }

  return live.map((tranche, i) => {
    const assets = Number(totalAssets[i]);
    // Some yield arrives as direct mzUSD transfers that bypass the epoch stream
    const apyBase = pricePerShare7d[i]
      ? ((pricePerShare[i] / pricePerShare7d[i]) ** (365 / WINDOW_DAYS) - 1) *
        100
      : undefined;

    return {
      pool: `${tranche}-${CHAIN}`.toLowerCase(),
      chain: utils.formatChain(CHAIN),
      project: 'mezzanine',
      symbol: symbols[i],
      tvlUsd: (assets / MZ_DECIMALS) * price,
      apyBase,
      underlyingTokens: [depositAsset],
      token: tranche,
      pricePerShare: Number(pricePerShare[i]) / MZ_DECIMALS,
      poolMeta: `${names[i]}, ${exitEpochs[i]}-epoch withdrawal`,
      url: `https://app.mezz.finance/vaults/${vault}`,
    };
  });
};

const apy = async () => {
  const api = new sdk.ChainApi({ chain: CHAIN });
  const [block7d] = await utils.getBlocksByTime(
    [Math.floor(Date.now() / 1000) - WINDOW_DAYS * 86400],
    CHAIN
  );
  const api7d = new sdk.ChainApi({ chain: CHAIN, block: block7d });
  const pools = await Promise.all(
    VAULTS.map((vault) =>
      vaultPools(api, api7d, vault).catch((e) => {
        console.error(`mezzanine: vault ${vault} failed: ${e.message}`);
        return [];
      })
    )
  );
  return pools.flat().filter(utils.keepFinite);
};

module.exports = {
  protocolId: '9245',
  timetravel: false,
  apy,
  url: 'https://app.mezz.finance',
};
