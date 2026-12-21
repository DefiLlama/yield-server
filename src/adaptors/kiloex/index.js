const sdk = require('@defillama/sdk');
const utils = require('../utils');

const DAY = 24 * 3600;
const APY_WINDOW_DAYS = 30;

// KiloEx HybridVault (holds the pledged assets) and the kUSDT/kUSDC ERC4626 share vault per live chain.
// Addresses: KiloStorage.hybridVaultAddr() and KiloStorage.stakeRewardAddr() on each chain.
// manta and bsquared were wound down and no longer carry pools.
const CHAINS = {
  op_bnb: {
    hybridVault: '0x1Bc6F42D6D1680115A52F82DFA29265085E91d93',
    shareVault: '0xA2E2F3726DF754C1848C8fd1CbeA6aAFF84FC5B2',
  },
  bsc: {
    hybridVault: '0xef7aF0804AAB3885da59a8236fabfA19DDc6Cf48',
    shareVault: '0x1c3f35F7883fc4Ea8C4BCA1507144DC6087ad0fb',
  },
  base: {
    hybridVault: '0xdf5ACC616cD3ea9556EC340a11B54859a393ebBB',
    shareVault: '0x43E3E6FFb2E363E64cD480Cbb7cd0CF47bc6b477',
  },
};

const GET_HToken_IDS_ABI = 'function getHTokenIds() view returns (uint256[])';
const HTOKEN_CONFIG_ABI =
  'function hTokenConfigs(uint256) view returns (address originToken, address hToken, uint256 ltv, uint256 liquidationThreshold, uint256 tokenPrecision)';
const SHARE_PRICE_ABI = 'uint:shareToAssetsPrice';
const SHARE_PRICE_UPDATED_ABI =
  'event ShareToAssetsPriceUpdated(uint256 price)';
// Public RPCs prune old state, so a 30-day-old eth_call can fail; walk the price-update logs back
// in 100k-block windows instead (the event is emitted every time shareToAssetsPrice changes).
const SHARE_PRICE_LOOKBACK_BLOCKS = 100_000;
const SHARE_PRICE_LOOKBACK_QUERIES = 20;

async function getPriorSharePrice(chain, shareVault, blockPrior) {
  try {
    const res = await sdk.api.abi.call({
      chain,
      target: shareVault,
      abi: SHARE_PRICE_ABI,
      block: blockPrior,
    });
    const price = Number(res.output);
    if (price > 0) return price;
  } catch (e) {
    // pruned state: fall back to the last ShareToAssetsPriceUpdated event at or before blockPrior
  }

  let toBlock = blockPrior;
  for (let i = 0; i < SHARE_PRICE_LOOKBACK_QUERIES && toBlock > 0; i++) {
    const fromBlock = Math.max(0, toBlock - SHARE_PRICE_LOOKBACK_BLOCKS + 1);
    const logs = await sdk.getEventLogs({
      chain,
      target: shareVault,
      eventAbi: SHARE_PRICE_UPDATED_ABI,
      fromBlock,
      toBlock,
    });
    for (let j = logs.length - 1; j >= 0; j--) {
      const price = Number(logs[j].args?.price);
      if (price > 0) return price;
    }
    toBlock = fromBlock - 1;
  }

  throw new Error('no share price update at or before the APY window');
}

// 30-day realized return of the kUSDT/kUSDC share vault, annualized the way KiloEx reports vault APY.
// yield-server-v2 drops rows with a negative apyBase unless the protocol is allowlisted, so floor at 0.
async function getVaultApy(chain, shareVault, timestamp) {
  const [blockPrior] = await utils.getBlocksByTime(
    [timestamp - APY_WINDOW_DAYS * DAY],
    chain
  );
  if (!blockPrior) throw new Error('no block for the APY window');

  const [priceNowRes, pricePrior] = await Promise.all([
    sdk.api.abi.call({ chain, target: shareVault, abi: SHARE_PRICE_ABI }),
    getPriorSharePrice(chain, shareVault, blockPrior),
  ]);

  const priceNow = Number(priceNowRes.output);
  if (!(priceNow > 0) || !(pricePrior > 0)) {
    throw new Error('invalid share price');
  }

  const apy = (priceNow / pricePrior - 1) * (365 / APY_WINDOW_DAYS) * 100;
  return Math.max(apy, 0);
}

async function getChainPools(chain, timestamp) {
  const { hybridVault, shareVault } = CHAINS[chain];

  const [idsRes, vaultApy] = await Promise.all([
    sdk.api.abi.call({ chain, target: hybridVault, abi: GET_HToken_IDS_ABI }),
    getVaultApy(chain, shareVault, timestamp),
  ]);

  const ids = idsRes.output || [];
  const configs = await Promise.all(
    ids.map(async (id) => {
      const res = await sdk.api.abi.call({
        chain,
        target: hybridVault,
        abi: HTOKEN_CONFIG_ABI,
        params: [id],
      });
      return res.output;
    })
  );

  const tokens = configs.map((config) => {
    const [originToken, , ltv, , tokenPrecision] = config;
    return {
      originToken: originToken.toLowerCase(),
      ltv: Number(ltv),
      tokenPrecision: Number(tokenPrecision),
    };
  });

  const [balanceRes, coins] = await Promise.all([
    Promise.all(
      tokens.map((token) =>
        sdk.api.abi.call({
          chain,
          target: token.originToken,
          abi: 'erc20:balanceOf',
          params: [hybridVault],
        })
      )
    ),
    utils.getPriceApiCoins(
      tokens.map((token) => `${chain}:${token.originToken}`)
    ),
  ]);

  const pools = [];
  tokens.forEach((token, i) => {
    const coin = coins[`${chain}:${token.originToken}`];
    const balance = Number(balanceRes[i].output);
    if (!coin || !(coin.price > 0) || !coin.symbol || !Number.isFinite(balance)) {
      console.error(
        `kiloex [${chain}] ${token.originToken}: missing price, symbol or balance`
      );
      return;
    }
    pools.push({
      pool: token.originToken,
      chain,
      project: 'kiloex',
      symbol: coin.symbol,
      tvlUsd: (balance / token.tokenPrecision) * coin.price,
      apyBase: (vaultApy * token.ltv) / 10000,
      underlyingTokens: [token.originToken],
      token: null,
    });
  });

  return pools;
}

const getApy = async (timestamp) => {
  const now = timestamp ? Number(timestamp) : Math.floor(Date.now() / 1000);
  const chains = Object.keys(CHAINS);
  const results = await Promise.allSettled(
    chains.map((chain) => getChainPools(chain, now))
  );

  if (results.every((result) => result.status === 'rejected')) {
    throw new Error('kiloex: no chain could be read');
  }

  const pools = [];
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') pools.push(...result.value);
    else console.error(`kiloex [${chains[i]}] failed: ${result.reason?.message}`);
  });

  return utils.removeDuplicates(pools);
};

module.exports = {
  protocolId: '3329',
  apyWindowDays: APY_WINDOW_DAYS,
  timetravel: false,
  apy: getApy,
  url: 'https://app.kiloex.io/trade/vault',
};
