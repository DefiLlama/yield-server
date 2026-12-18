const sdk = require('@defillama/sdk');
const axios = require('axios');
const { getPriceApiUrl } = require('../utils');

// Flying Tulip ftUSD — yield-bearing stablecoin staked into sftUSD and
// auto-compounding ssftUSD.
//
// - sftUSD: 1:1 ERC-4626 EpochRewardsVault where protocol fees collected by the
//   ftUSD MintAndRedeem engine buy FT on the open market and distribute it per
//   settled epoch. FT total supply is fixed; nothing is minted, so the reward
//   APY is economic rather than emission-driven.
// - ssftUSD: ERC-4626 auto-compounding wrapper (18-decimal shares, 6-decimal
//   ftUSD underlying) that compounds sftUSD rewards back into ftUSD, growing
//   its price per share (convertToAssets).
//
// Sources:
//   - https://api.flyingtulip.com/ftusd/contracts/all
//   - https://flyingtulipdotcom.github.io/deployments/prod-eth-ftusd.toon
//   - https://flyingtulipdotcom.github.io/deployments/prod-sonic-ftusd.toon

const SFT_USD = {
  ethereum: '0xeb48218a4c35C814C7678cBcae88C6Ee037F7625',
  sonic: '0xD1E5A86f1005F6356Bd022C587dE0f430CD2aeb1',
  bsc: '0xe1716796d6Bf37e4049bdb6e1150Cb713800FeEe',
};

// Canonical Ethereum auto-compounding ssftUSD ERC-4626 vault (18 decimals).
const SSFT_USD_ETH = '0x232128844e5aF56fD4B3f8BF97e08aB477282Ab5';

// Ethereum USDC (6 decimals) and Morpho Blue ssftUSD/USDC leveraged loop market.
const USDC_ETH = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const MORPHO_GRAPH_URL = 'https://api.morpho.org/graphql';
const MORPHO_SSFT_USDC_MARKET_ID =
  '0xfdf78c1ecec460f0d54bbf1b2475227e36eb25ee7692562f5d433df2bf80259d';

// ftUSD is a CREATE2-deterministic deployment (6 decimals) with the same
// address on every supported chain.
const FTUSD = '0xF7D85EC4E7710f71992752eac2111312e73E9C9C';

// FT reward token (18 decimals). Same address across Ethereum, Sonic, and BSC
// per the on-chain EpochRewardsVault.FT() reference.
const FT = '0x5DD1A7A369e8273371d2DBf9d83356057088082c';

const ABI_EPOCH = 'function epoch() view returns (uint32)';
const ABI_EPOCHS =
  'function epochs(uint32) view returns (uint40 t_end, uint256 S_end, uint256 rateRay, uint256 X_end, uint256 rewardAmount, uint256 stakeTime)';
const ABI_TOTAL_ASSETS = 'function totalAssets() view returns (uint256)';
const ABI_CONVERT_TO_ASSETS =
  'function convertToAssets(uint256 shares) view returns (uint256)';

const SFT_WINDOW_DAYS = 30;
const SSFT_WINDOW_DAYS = 7;
const SECONDS_PER_DAY = 86400;
const EPOCH_BATCH_SIZE = 100;

// 1,000,000 ssftUSD shares (18 decimals) = 1e24, giving 12 decimal digits of
// precision in convertToAssets (ftUSD has 6 decimals) so 7-day PPS deltas are
// free of integer truncation noise.
const SSFT_PPS_SHARES = '1000000000000000000000000';
const SSFT_PPS_SCALE = 1e12;

const CHAIN_LABEL = {
  ethereum: 'Ethereum',
  sonic: 'Sonic',
  bsc: 'Binance',
};

const fetchSftWindowRewardsWei = async (vault, chain, windowStart) => {
  const latestEpoch = Number(
    (
      await sdk.api.abi.call({
        target: vault,
        abi: ABI_EPOCH,
        chain,
      })
    ).output
  );
  if (latestEpoch <= 0) return 0n;

  let totalRewardWei = 0n;
  let cursor = latestEpoch;
  while (cursor >= 1) {
    const start = Math.max(1, cursor - EPOCH_BATCH_SIZE + 1);
    const calls = [];
    for (let id = cursor; id >= start; id--) {
      calls.push({ target: vault, params: [id] });
    }
    const res = (
      await sdk.api.abi.multiCall({
        calls,
        abi: ABI_EPOCHS,
        chain,
      })
    ).output;

    let hitOlder = false;
    for (const entry of res) {
      if (!entry.output) continue;
      const tEnd = Number(entry.output.t_end);
      if (tEnd < windowStart) {
        hitOlder = true;
        break;
      }
      totalRewardWei += BigInt(entry.output.rewardAmount);
    }
    if (hitOlder || start === 1) break;
    cursor = start - 1;
  }

  return totalRewardWei;
};

const apy = async () => {
  // FT price is fetched best effort. If coins.llama.fi misses or returns 0 the
  // price is unknown, so apyReward is reported as null (rewards can't be
  // valued) rather than 0 (which would assert there were no rewards).
  let ftPrice = null;
  try {
    const ftPriceKey = `ethereum:${FT}`;
    const resp = await axios.get(
      getPriceApiUrl(`/prices/current/${ftPriceKey}`)
    );
    const candidate = resp.data?.coins?.[ftPriceKey]?.price;
    if (typeof candidate === 'number' && candidate > 0) ftPrice = candidate;
  } catch (_) {
    ftPrice = null;
  }

  const pools = [];
  const nowSec = Math.floor(Date.now() / 1000);
  const sftWindowStart = nowSec - SFT_WINDOW_DAYS * SECONDS_PER_DAY;

  for (const chain of Object.keys(SFT_USD)) {
    const vault = SFT_USD[chain];

    // sftUSD is an ERC4626 with 1:1 share-to-asset ratio (no pricePerShare
    // growth) so totalSupply equals the staked ftUSD assets, which is
    // dollar-pegged and 6-decimal. tvlUsd = totalSupply / 1e6.
    const totalSupply = (
      await sdk.api.abi.call({
        target: vault,
        abi: 'erc20:totalSupply',
        chain,
      })
    ).output;
    const tvlUsd = Number(totalSupply) / 1e6;

    const totalRewardWei = await fetchSftWindowRewardsWei(
      vault,
      chain,
      sftWindowStart
    );

    // Scale wei down to FT in the BigInt domain first to keep precision.
    const FT_DECIMALS = 18n;
    const PRECISION = 6n; // 1e6 FT-units of precision in the final number
    const scaled = totalRewardWei / 10n ** (FT_DECIMALS - PRECISION);
    const rewardFt = Number(scaled) / Number(10n ** PRECISION);

    // Missing price => apyReward null (rewards can't be valued). Price known
    // but no/zero rewards => apyReward 0 (genuinely no yield this window).
    let apyReward = null;
    if (ftPrice !== null) {
      const rewardUsd = rewardFt * ftPrice;
      apyReward =
        tvlUsd > 0 && rewardUsd > 0
          ? (rewardUsd / tvlUsd) * (365 / SFT_WINDOW_DAYS) * 100
          : 0;
    }

    pools.push({
      pool: `${vault}-${chain}`.toLowerCase(),
      token: vault,
      chain: CHAIN_LABEL[chain],
      project: 'flying-tulip-ftusd',
      symbol: 'sftUSD',
      tvlUsd,
      apyReward,
      rewardTokens: [FT],
      underlyingTokens: [FTUSD],
      poolMeta: 'staked ftUSD (FT rewards bought on open market)',
      url: 'https://flyingtulip.com/ftusd/',
    });
  }

  // Canonical Ethereum ssftUSD (auto-compounding ERC-4626 vault).
  const latestEthBlock = await sdk.api.util.getLatestBlock('ethereum');
  const [ssftTotalAssets, ssftNowAssets] = await Promise.all([
    sdk.api.abi.call({
      target: SSFT_USD_ETH,
      abi: ABI_TOTAL_ASSETS,
      chain: 'ethereum',
      block: latestEthBlock.number,
    }),
    sdk.api.abi.call({
      target: SSFT_USD_ETH,
      abi: ABI_CONVERT_TO_ASSETS,
      params: [SSFT_PPS_SHARES],
      chain: 'ethereum',
      block: latestEthBlock.number,
    }),
  ]);

  const ssftTvlUsd = Number(ssftTotalAssets.output) / 1e6;
  const ssftPricePerShare = Number(ssftNowAssets.output) / SSFT_PPS_SCALE;

  let ssftApyBase = null;
  try {
    const pastTs =
      latestEthBlock.timestamp - SSFT_WINDOW_DAYS * SECONDS_PER_DAY;
    const pastBlock = await sdk.api.util.lookupBlock(pastTs, {
      chain: 'ethereum',
    });
    const ssftPastAssets = await sdk.api.abi.call({
      target: SSFT_USD_ETH,
      abi: ABI_CONVERT_TO_ASSETS,
      params: [SSFT_PPS_SHARES],
      chain: 'ethereum',
      block: pastBlock.block,
    });
    const pastPps = Number(ssftPastAssets.output) / SSFT_PPS_SCALE;
    const elapsedDays =
      (latestEthBlock.timestamp - pastBlock.timestamp) / SECONDS_PER_DAY;
    if (pastPps > 0 && elapsedDays > 0) {
      ssftApyBase =
        ssftPricePerShare > pastPps
          ? (Math.pow(ssftPricePerShare / pastPps, 365 / elapsedDays) - 1) * 100
          : 0;
    }
  } catch (_) {
    ssftApyBase = null;
  }

  if (ssftApyBase !== null) {
    pools.push({
      pool: `${SSFT_USD_ETH}-ethereum`.toLowerCase(),
      token: SSFT_USD_ETH,
      chain: 'Ethereum',
      project: 'flying-tulip-ftusd',
      symbol: 'ssftUSD',
      tvlUsd: ssftTvlUsd,
      apyBase: ssftApyBase,
      pricePerShare: ssftPricePerShare,
      underlyingTokens: [FTUSD],
      poolMeta: 'auto-compounding staked ftUSD',
      isIntrinsicSource: true,
      url: 'https://flyingtulip.com/ftusd/loop/?chainId=1',
    });

    // Ethereum Morpho Blue ssftUSD/USDC leveraged loop pool.
    // Reports net equity TVL (collateral - borrow) and realized aggregate loop
    // APY at the market's active average leverage so borrowed USDC is never
    // double-counted.
    try {
      const morphoResp = await axios.post(
        MORPHO_GRAPH_URL,
        {
          query: `
            query ($marketId: String!) {
              markets(where: { chainId_in: [1], uniqueKey_in: [$marketId] }) {
                items {
                  lltv
                  state {
                    collateralAssetsUsd
                    borrowAssetsUsd
                    borrowApy
                    netBorrowApy
                  }
                }
              }
            }
          `,
          variables: { marketId: MORPHO_SSFT_USDC_MARKET_ID },
        },
        {
          timeout: 15000,
          signal: AbortSignal.timeout(15000),
        }
      );

      const market = morphoResp.data?.data?.markets?.items?.[0];
      const collateralUsd = Number(market?.state?.collateralAssetsUsd);
      const borrowUsd = Number(market?.state?.borrowAssetsUsd);
      const netEquityUsd = collateralUsd - borrowUsd;

      if (
        Number.isFinite(collateralUsd) &&
        Number.isFinite(borrowUsd) &&
        netEquityUsd > 0 &&
        borrowUsd > 0
      ) {
        const leverage = collateralUsd / netEquityUsd;
        const borrowApyPct =
          Number(market.state.netBorrowApy ?? market.state.borrowApy) * 100;
        const loopApyBase =
          ssftApyBase * leverage - borrowApyPct * (leverage - 1);

        if (Number.isFinite(loopApyBase)) {
          pools.push({
            pool: `${SSFT_USD_ETH}-morpho-loop-ethereum`.toLowerCase(),
            token: null,
            chain: 'Ethereum',
            project: 'flying-tulip-ftusd',
            symbol: 'ssftUSD-USDC',
            tvlUsd: netEquityUsd,
            apyBase: Math.max(0, loopApyBase),
            underlyingTokens: [SSFT_USD_ETH, USDC_ETH],
            poolMeta: `Morpho Blue loop (${leverage.toFixed(1)}x avg)`,
            url: 'https://flyingtulip.com/ftusd/loop/?chainId=1',
          });
        }
      }
    } catch (_) {
      // Best effort: never let a transient Morpho API error break existing pools.
    }
  }

  return pools;
};

module.exports = {
  protocolId: '7759',
  apy,
  url: 'https://flyingtulip.com/ftusd/',
};
