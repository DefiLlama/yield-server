/**
 * Pro Yield — Pro Yield Earn USDC (pydUSDC) on HyperEVM (Hyperliquid L1, chain 999).
 *
 * Source: on-chain reads only (Morpho Vault V2 + Morpho Blue + AdaptiveCurveIrm).
 *   - tvlUsd    = vault.totalAssets (USDC, 6 dp) * USDC price
 *   - apyBase   = allocation-weighted supply APY across the vault's six Morpho
 *                 markets (per-second IRM borrowRateView x utilisation x (1-fee),
 *                 compounded over 365 days), weighted by the adapter's
 *                 expectedSupplyAssets, after the vault performance fee.
 *   - token     = the pydUSDC vault share token (the vault contract).
 * No custom contract; stock Morpho Vault V2 + MorphoMarketV1AdapterV2.
 */
const utils = require('../utils');

let ethers;
try {
  ethers = require('ethers');
} catch (e) {
  ethers = null;
}

const CHAIN = 'hyperliquid'; // DefiLlama chain key -> formatChain -> 'Hyperliquid L1'
const RPC = 'https://rpc.hyperliquid.xyz/evm';
const VAULT = '0xd97d2765D78017486209123D3eFc6E13F4fA0051';
const ADAPTER = '0x6fAe56fB3ec61b8738C3C7223a3Dc99E7119D51E';
const USDC = '0xb88339CB7199b77E23DB6E890353E22632Ba630F';
const MORPHO = '0x68e37dE8d93d3496ae143F2E900490f6280C57cD';

// The six Morpho Blue markets the vault's curator can allocate to
// (kHYPE77, WHYPE77, kHYPE62, wstHYPE77, UBTC77, WHYPE86).
const MARKET_IDS = [
  '0x96c47d3797394dd25e33f814216793a89d2e6edcc54d1dac3ab4c2b2d82a73b9',
  '0xd7d38220652d19c87099c3b23de9a70a1893620a050c635d1a94bd947c9c59a8',
  '0xe7aa046832007a975d4619260d221229e99cc27da2e6ef162881202b4cd2349b',
  '0xcac72237bf1391fd999e993cb8824dc38d4ef941856fc9c2680b96b8961b133b',
  '0x45af9c72aa97978e143a646498c8922058b7c6f18b6f7b05d7316c8cf7ab942f',
  '0xf1c3d487f417d00952e037e551fa01ec663092139d90e31fc901b3cd83f84ebb',
];

const VAULT_ABI = [
  'function totalAssets() view returns (uint256)',
  'function totalSupply() view returns (uint256)',
  'function performanceFee() view returns (uint96)',
  'function convertToAssets(uint256) view returns (uint256)',
];
const ADAPTER_ABI = [
  'function expectedSupplyAssets(bytes32) view returns (uint256)',
];
const MORPHO_ABI = [
  'function market(bytes32) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)',
  'function idToMarketParams(bytes32) view returns (address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)',
];
const IRM_ABI = [
  'function borrowRateView((address,address,address,address,uint256) marketParams,(uint128,uint128,uint128,uint128,uint128,uint128) market) view returns (uint256)',
];

const num = (x) => Number(x && x.toString ? x.toString() : x);
const YEAR_SECONDS = 365 * 24 * 3600;

const getProvider = () => {
  if (ethers && ethers.providers && ethers.providers.JsonRpcProvider)
    return new ethers.providers.JsonRpcProvider(RPC);
  return new ethers.JsonRpcProvider(RPC);
};

const apy = async () => {
  const provider = getProvider();
  const vault = new ethers.Contract(VAULT, VAULT_ABI, provider);
  const adapter = new ethers.Contract(ADAPTER, ADAPTER_ABI, provider);
  const morpho = new ethers.Contract(MORPHO, MORPHO_ABI, provider);

  const [totalAssetsR, totalSupplyR, perfFeeR, sharePriceR] = await Promise.all([
    vault.totalAssets(),
    vault.totalSupply(),
    vault.performanceFee(),
    vault.convertToAssets('1000000000000000000'), // 1 share (18 dp) -> USDC (6 dp)
  ]);

  const totalAssetsUsd = num(totalAssetsR) / 1e6;
  const totalSupply = num(totalSupplyR) / 1e18;
  const perfFeePct = num(perfFeeR) / 1e16; // performanceFee is a 1e18 wad percent
  const pricePerShare = num(sharePriceR) / 1e6;

  let weighted = 0;
  for (const id of MARKET_IDS) {
    const [st, p] = await Promise.all([morpho.market(id), morpho.idToMarketParams(id)]);
    const supplyAssets = num(st[0] ?? st.totalSupplyAssets);
    const borrowAssets = num(st[2] ?? st.totalBorrowAssets);
    const fee = num(st[5] ?? st.fee);
    if (!supplyAssets) continue;

    const params = [p[0], p[1], p[2], p[3], p[4]];
    const state = [st[0], st[1], st[2], st[3], st[4], st[5]];
    let rate = 0n;
    try {
      const irm = new ethers.Contract(p[3] ?? p.irm, IRM_ABI, provider);
      rate = await irm.borrowRateView(params, state);
    } catch (e) {
      continue; // a market whose IRM call fails contributes 0 weight
    }

    const util = borrowAssets / supplyAssets;
    const borrowRatePerSec = num(rate) / 1e18;
    const supplyRatePerSec = borrowRatePerSec * util * (1 - fee / 1e18);
    const supplyApyPct = (Math.pow(1 + supplyRatePerSec, YEAR_SECONDS) - 1) * 100;

    const alloc = num(await adapter.expectedSupplyAssets(id)) / 1e6;
    weighted += alloc * supplyApyPct;
  }

  const grossApy = totalAssetsUsd > 0 ? weighted / totalAssetsUsd : 0;
  const netApy = grossApy * (1 - perfFeePct / 100);

  let priceUsd = 1;
  try {
    const keys = [`${CHAIN}:${USDC}`];
    const prices = (await utils.getPriceApiData(`/prices/current/${keys.join(',')}`)).coins;
    priceUsd = prices[`${CHAIN}:${USDC}`]?.price || 1;
  } catch (e) {
    priceUsd = 1; // USDC; fall back to par if the price API fails
  }

  const tvlUsd = totalAssetsUsd * priceUsd;

  return [
    {
      pool: `${VAULT}-${CHAIN}`.toLowerCase(),
      chain: utils.formatChain(CHAIN),
      project: 'pro-yield',
      symbol: 'USDC',
      tvlUsd,
      apyBase: netApy,
      pricePerShare,
      underlyingTokens: [USDC],
      token: VAULT,
      poolMeta: 'pydUSDC · Earn USDC (Morpho Vault V2)',
      url: 'https://pyd.fi',
    },
  ].filter((p) => utils.keepFinite(p));
};

module.exports = {
  protocolId: '9144',
  timetravel: false,
  apy,
  url: 'https://pyd.fi',
};
