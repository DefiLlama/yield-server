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
const SHARE_PRICE_UPDATED_ABI = 'event ShareToAssetsPriceUpdated(uint256)';
const LOG_CHUNK_BLOCKS = 100000;
const LOG_CHUNK_LIMIT = 30;

// The vault emits ShareToAssetsPriceUpdated every time the share price changes, so the last event at
// or before the prior block carries the same value as shareToAssetsPrice() at that block. Reading the
// event keeps the APY window working when the chain RPC cannot serve historical state (for example a
// lagging archive node that the SDK drops), because logs are served by non-archive RPCs too.
async function getPriorSharePriceFromLogs(chain, shareVault, blockPrior) {
  for (let i = 0; i < LOG_CHUNK_LIMIT; i++) {
    const toBlock = blockPrior - i * LOG_CHUNK_BLOCKS;
    if (toBlock <= 0) break;
    const fromBlock = Math.max(0, toBlock - LOG_CHUNK_BLOCKS + 1);
    const logs = await sdk.getEventLogs({
      chain,
      target: shareVault,
      fromBlock,
      toBlock,
      eventAbi: SHARE_PRICE_UPDATED_ABI,
    });
    if (logs.length) return Number(logs[logs.length - 1].args[0]);
  }
  return null;
}

// 30-day realized return of the kUSDT/kUSDC share vault, annualized the way KiloEx reports vault APY.
// yield-server-v2 drops rows with a negative apyBase unless the protocol is allowlisted, so floor at 0.
async function getVaultApy(chain, shareVault, timestamp) {
  const [blockPrior] = await utils.getBlocksByTime(
    [timestamp - APY_WINDOW_DAYS * DAY],
    chain
  );
  if (!blockPrior) throw new Error('no block for the APY window');

  const [priceNowRes, pricePriorRes] = await Promise.all([
    sdk.api.abi.call({ chain, target: shareVault, abi: SHARE_PRICE_ABI }),
    sdk.api.abi.call({
      chain,
      target: shareVault,
      abi: SHARE_PRICE_ABI,
      block: blockPrior,
    }).catch(() => null),
  ]);

  const priceNow = Number(priceNowRes.output);
  let pricePrior = Number(pricePriorRes && pricePriorRes.output);
  if (!(pricePrior > 0)) {
    pricePrior = await getPriorSharePriceFromLogs(chain, shareVault, blockPrior);
  }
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
