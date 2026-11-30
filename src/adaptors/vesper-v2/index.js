const sdk = require('@defillama/sdk');
const utils = require('../utils');

// Vesper 2, the backend of Odyssey Earn. Users mint USDv / ETHv 1:1 against
// USDC / WETH and stake them in an ERC4626 staking vault (sUSDv / sETHv). Each
// vault's YieldDistributor streams harvested strategy yield into it at
// `rewardRate` (assets per second, scaled by 1e18) until `periodFinish`.
const CHAIN = 'ethereum';

const VAULTS = [
  {
    vault: '0x7473Da16F17abA0D920605e1F9560A99a6F6314A', // sUSDv
    collateral: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', // USDC
    id: 'susdv',
  },
  {
    vault: '0x1E0cFbFA5BD27beC4e26b7fE6F4b55E83C2b4a2c', // sETHv
    collateral: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', // WETH
    id: 'sethv',
  },
];

const SECONDS_PER_YEAR = 31536000;
const REWARD_RATE_PRECISION = 1e18;

const call = (abi, calls) =>
  sdk.api.abi
    .multiCall({ abi, calls, chain: CHAIN, permitFailure: false })
    .then(({ output }) => output.map((o) => o.output));

const apy = async () => {
  const vaults = VAULTS.map((v) => v.vault);
  const onVaults = (abi) => call(abi, vaults.map((target) => ({ target })));

  const [distributors, peggedTokens, symbols, totalAssets] = await Promise.all([
    onVaults('address:yieldDistributor'),
    onVaults('address:asset'),
    onVaults('string:symbol'),
    onVaults('uint256:totalAssets'),
  ]);

  const onDistributors = (abi) =>
    call(abi, distributors.map((target) => ({ target })));
  const [rewardRates, periodFinishes, assetDecimals, sharePrices] =
    await Promise.all([
      onDistributors('uint256:rewardRate'),
      onDistributors('uint256:periodFinish'),
      call(
        'uint8:decimals',
        peggedTokens.map((target) => ({ target }))
      ),
      call(
        'function convertToAssets(uint256) view returns (uint256)',
        vaults.map((target) => ({ target, params: [(1e18).toString()] }))
      ),
    ]);

  const { pricesByAddress } = await utils.getPrices(
    VAULTS.map((v) => v.collateral),
    CHAIN
  );

  const now = Math.floor(Date.now() / 1000);

  return VAULTS.map(({ vault, collateral, id }, i) => {
    const scale = 10 ** Number(assetDecimals[i]);
    const staked = Number(totalAssets[i]) / scale;
    // USDv / ETHv are minted 1:1 against the collateral and have no price of
    // their own, so the staked amount is valued at the collateral's price.
    const price = pricesByAddress[collateral.toLowerCase()];

    // Streamed yield over what the vault holds, not compounded (the lower
    // bound). Zero once the stream ends.
    let apyBase = 0;
    if (Number(periodFinishes[i]) > now && staked > 0) {
      apyBase =
        ((Number(rewardRates[i]) / REWARD_RATE_PRECISION / scale) *
          SECONDS_PER_YEAR *
          100) /
        staked;
    }

    return {
      pool: `${vault}-${CHAIN}`.toLowerCase(),
      chain: utils.formatChain(CHAIN),
      project: 'vesper-v2',
      symbol: symbols[i],
      tvlUsd: staked * price,
      apyBase,
      poolMeta: 'Odyssey Earn',
      pricePerShare: Number(sharePrices[i]) / scale,
      underlyingTokens: [collateral],
      token: vault,
      url: `https://app.odyssey.finance/en/earn/${id}`,
    };
  });
};

module.exports = {
  protocolId: '9353',
  timetravel: false,
  apy,
  url: 'https://app.odyssey.finance/en/earn',
};
