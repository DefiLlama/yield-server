const sdk = require('@defillama/sdk');
const axios = require('axios');
const utils = require('../utils');

// Flying Tulip Lend — multi-chain lending protocol deployed on Ethereum, Sonic,
// and BNB Smart Chain. Idle reserve liquidity sits in ftYieldWrapperV2 vaults
// deployed across external yield strategies, so supplier APY blends borrower
// interest with underlying wrapper strategy yield.
//
// Reserve liquidity (`cash`, `borrows`, `reserves`) and risk config
// (`ftYieldWrapper`, `mmBps`, `borrowable`, `collateral`, `enabled`) are read
// on-chain via LendingLens and PositionsManager -> ConfigRegistry. Reserve
// discovery, blended strategy+borrow APYs, supply/borrow caps, and pause flags
// are read from https://api.flyingtulip.com/mm/lend.

const LEND_API = 'https://api.flyingtulip.com/mm/lend';
const LEND_URL = 'https://flyingtulip.com/lend';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

const CHAINS = {
  1: {
    sdkChain: 'ethereum',
    lendingLens: '0x3682168023e6ba8d1f995fda1d920827c5a8a43e',
    positionsManager: '0xbe4050a73a7Fb384c65E885a15C33461A4B20055',
  },
  146: {
    sdkChain: 'sonic',
    lendingLens: '0x3682168023e6ba8d1f995fda1d920827c5a8a43e',
    positionsManager: '0xbe4050a73a7Fb384c65E885a15C33461A4B20055',
  },
  56: {
    sdkChain: 'bsc',
    lendingLens: '0xc374d2ae274f31bf53c561d0b4024136cc692f48',
    positionsManager: '0xB36d39C72d66153B7f32E1320BEe3280657353Bd',
  },
};

const ABI = {
  pmConfig: 'function config() view returns (address)',
  marginHfSafeBps: 'function marginHfSafeBps() view returns (uint16)',
  assetState:
    'function assetState(address) view returns (uint256 cash, uint256 borrows, uint256 reserves, uint256 utilWad)',
  getAssetCfg:
    'function getAssetCfg(address asset) view returns ((address irm, uint16 mmBps, bool enabled, address ftYieldWrapper, bool borrowable, bool collateral))',
};

const isNonZeroAddress = (addr) =>
  typeof addr === 'string' &&
  /^0x[0-9a-fA-F]{40}$/.test(addr) &&
  addr.toLowerCase() !== ZERO_ADDRESS;

const scaleUnits = (raw, decimals) => {
  const value = BigInt(raw || 0);
  if (value === 0n) return 0;
  const scale = 10n ** BigInt(decimals);
  const whole = value / scale;
  const frac = value % scale;
  return Number(whole) + Number(frac) / Number(scale);
};

const fetchLlamaPrices = async (priceKeys) => {
  if (!priceKeys.length) return {};
  try {
    const { data } = await axios.get(
      `https://coins.llama.fi/prices/current/${priceKeys.join(',')}`
    );
    return data?.coins ?? {};
  } catch (_) {
    return {};
  }
};

const apy = async () => {
  const { data: apiResp } = await axios.get(LEND_API);
  const apiChains = apiResp?.data?.chains ?? apiResp?.chains ?? [];

  const supportedChains = apiChains.filter(
    (c) => CHAINS[c.chainId] && Array.isArray(c.assets) && c.assets.length > 0
  );

  // Batch-fetch DefiLlama token prices for all reserves across chains.
  const priceKeys = [];
  for (const chainEntry of supportedChains) {
    const { sdkChain } = CHAINS[chainEntry.chainId];
    for (const asset of chainEntry.assets) {
      if (isNonZeroAddress(asset.address)) {
        priceKeys.push(`${sdkChain}:${asset.address.toLowerCase()}`);
      }
    }
  }
  const llamaPrices = await fetchLlamaPrices([...new Set(priceKeys)]);

  const pools = [];

  for (const chainEntry of supportedChains) {
    const cfg = CHAINS[chainEntry.chainId];
    const { sdkChain, lendingLens, positionsManager } = cfg;
    const assets = chainEntry.assets.filter((a) => isNonZeroAddress(a.address));
    if (!assets.length) continue;

    const configRegistry = (
      await sdk.api.abi.call({
        target: positionsManager,
        abi: ABI.pmConfig,
        chain: sdkChain,
      })
    ).output;

    const [statesRes, cfgsRes, hfSafeRes] = await Promise.all([
      sdk.api.abi.multiCall({
        target: lendingLens,
        abi: ABI.assetState,
        calls: assets.map((a) => ({ params: [a.address] })),
        chain: sdkChain,
        permitFailure: true,
      }),
      sdk.api.abi.multiCall({
        target: configRegistry,
        abi: ABI.getAssetCfg,
        calls: assets.map((a) => ({ params: [a.address] })),
        chain: sdkChain,
        permitFailure: true,
      }),
      sdk.api.abi.call({
        target: configRegistry,
        abi: ABI.marginHfSafeBps,
        chain: sdkChain,
      }),
    ]);

    const hfSafeGate = Number(hfSafeRes.output) / 10000;
    let minBorrowMm = Infinity;
    for (let i = 0; i < assets.length; i++) {
      const assetCfg = cfgsRes.output[i]?.output;
      if (!assetCfg || !assetCfg.enabled || !assetCfg.borrowable) continue;
      const dMm = Number(assetCfg.mmBps ?? assets[i].mmBps ?? 0) / 10000;
      if (Number.isFinite(dMm) && dMm >= 0 && dMm < minBorrowMm) {
        minBorrowMm = dMm;
      }
    }

    for (let i = 0; i < assets.length; i++) {
      const asset = assets[i];
      const state = statesRes.output[i]?.output;
      const assetCfg = cfgsRes.output[i]?.output;
      if (!state || !assetCfg || !assetCfg.enabled) continue;

      const decimals = Number(asset.decimals ?? asset.tokenData?.decimals ?? 18);
      const addrLower = asset.address.toLowerCase();
      const priceKey = `${sdkChain}:${addrLower}`;
      const llamaPrice = llamaPrices[priceKey]?.price;
      const fallbackPrice =
        Number(asset.oracleTokenPrice) || Number(asset.tokenprice) || 0;
      const priceUsd =
        typeof llamaPrice === 'number' && llamaPrice > 0
          ? llamaPrice
          : fallbackPrice;
      if (!Number.isFinite(priceUsd) || priceUsd <= 0) continue;

      const cashTokens = scaleUnits(state.cash, decimals);
      const borrowTokens = scaleUnits(state.borrows, decimals);
      const totalSupplyUsd = (cashTokens + borrowTokens) * priceUsd;
      const totalBorrowUsd = borrowTokens * priceUsd;
      const tvlUsd = Math.max(0, totalSupplyUsd - totalBorrowUsd);

      const wrapperAddr = isNonZeroAddress(assetCfg.ftYieldWrapper)
        ? assetCfg.ftYieldWrapper.toLowerCase()
        : null;

      const mmBps = Number(assetCfg.mmBps ?? asset.mmBps ?? 0);
      const isCollateral = Boolean(assetCfg.collateral);
      let ltv = 0;
      if (
        isCollateral &&
        Number.isFinite(hfSafeGate) &&
        hfSafeGate > 0 &&
        Number.isFinite(minBorrowMm) &&
        mmBps >= 0 &&
        mmBps <= 10000
      ) {
        const mmCollateral = mmBps / 10000;
        const maxRatio =
          (1 - hfSafeGate * mmCollateral) / (1 + hfSafeGate * minBorrowMm);
        ltv =
          maxRatio > 0 ? Math.floor(Math.min(1, maxRatio) * 10000) / 10000 : 0;
      }

      const apyBase = Number.isFinite(Number(asset.supplyApyPct))
        ? Math.max(0, Number(asset.supplyApyPct))
        : 0;
      const apyBaseBorrow = Number.isFinite(Number(asset.borrowApyPct))
        ? Math.max(0, Number(asset.borrowApyPct))
        : 0;

      const borrowable = Boolean(assetCfg.borrowable);
      const borrowCapTokens = Number(asset.globalMetrics?.borrowCap);
      const borrowCapRemainingUsd =
        Number.isFinite(borrowCapTokens) && borrowCapTokens > 0
          ? Math.max(0, (borrowCapTokens - borrowTokens) * priceUsd)
          : tvlUsd;
      const availableBorrowUsd = borrowable
        ? Math.max(0, Math.min(tvlUsd, borrowCapRemainingUsd))
        : 0;

      const supplyCapTokens = Number(asset.globalMetrics?.supplyCap);
      const supplyCapUsd =
        Number.isFinite(supplyCapTokens) && supplyCapTokens > 0
          ? supplyCapTokens * priceUsd
          : undefined;

      const pool = {
        pool: `${wrapperAddr || addrLower}-${sdkChain}`.toLowerCase(),
        chain: utils.formatChain(sdkChain),
        project: 'flying-tulip-lend',
        symbol: utils.formatSymbol(asset.symbol),
        tvlUsd,
        apyBase,
        apyBaseBorrow,
        totalSupplyUsd,
        totalBorrowUsd,
        availableBorrowUsd,
        ...(supplyCapUsd !== undefined ? { supplyCapUsd } : {}),
        ltv,
        borrowable,
        ...(asset.isDepositPaused ? { frozen: true } : {}),
        underlyingTokens: [addrLower],
        borrowToken: addrLower,
        token: wrapperAddr,
        url: LEND_URL,
      };

      pools.push(pool);
    }
  }

  return pools;
};

module.exports = {
  timetravel: false,
  apy,
  url: LEND_URL,
  protocolId: '7750',
};
