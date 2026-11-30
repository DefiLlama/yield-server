const axios = require('axios');
const sdk = require('@defillama/sdk');
const providers = require('@defillama/sdk/build/providers.json');
const utils = require('../utils');
const { addMerklRewardApy } = require('../merkl/merkl-additional-reward');

const FUSION_API_URL = 'https://api.ipor.io/v2/fusion/vaults';
const MERKL_PROTOCOL_ID = 'ipor';

const CHAINS = [
  'ethereum',
  'arbitrum',
  'base',
  'unichain',
  'flare',
  'ink',
  'plasma',
  'avax',
  'katana',
  'hyperliquid',
  'robinhood',
  'monad',
];
const CHAIN_BY_ID = Object.fromEntries(
  CHAINS.map((chain) => [providers[chain].chainId, chain])
);
// DefiLlama chain name -> app.ipor.io chain name (only where they differ)
const IPOR_CHAIN_NAME = {
  avax: 'avalanche',
  hyperliquid: 'hyperevm',
};

// API returns null (or omits) apy/tvl fields for some vaults; treat them as 0
const toNumber = (value) => Number(value ?? 0);

// TVL read on-chain (asset() + totalAssets(), priced via coins API), same as the
// ipor-fusion adapter in DefiLlama-Adapters. Returns tvlUsd keyed by vault address.
async function getTvlUsdByVault(chain, addresses) {
  const calls = addresses.map((target) => ({ target }));
  const [assets, totalAssets] = await Promise.all(
    ['address:asset', 'uint256:totalAssets'].map((abi) =>
      sdk.api.abi.multiCall({ chain, calls, abi, permitFailure: true })
    )
  );
  const coins = await utils.getPriceApiCoins(
    assets.output
      .filter(({ output }) => output)
      .map(({ output }) => `${chain}:${output.toLowerCase()}`)
  );

  return Object.fromEntries(
    addresses.map((address, i) => {
      const asset = assets.output[i].output;
      const coin = asset && coins[`${chain}:${asset.toLowerCase()}`];
      const balance = totalAssets.output[i].output;
      const tvlUsd =
        coin && balance
          ? (Number(balance) / 10 ** coin.decimals) * coin.price
          : 0;
      return [address.toLowerCase(), tvlUsd];
    })
  );
}

function buildPool(vault, tvlUsd) {
  const chain = CHAIN_BY_ID[vault.chainId];
  // underlyingAssetApy is intentionally left out: DefiLlama manages it on the frontend
  // apyReward and rewardTokens are set in withRewards
  return {
    pool: vault.address,
    chain,
    project: 'ipor-fusion',
    symbol: vault.asset,
    tvlUsd,
    apyBase: toNumber(vault.apy),
    underlyingTokens: [vault.assetAddress],
    poolMeta: vault.name,
    url: `https://app.ipor.io/fusion/${
      IPOR_CHAIN_NAME[chain] || chain
    }/${vault.address.toLowerCase()}`,
  };
}

// A campaign hook can redirect every reward to a fixed recipient. When that
// recipient is the vault itself, depositors are not paid by Merkl: the rewards
// are claimed into the vault and the API already reports them as rewardsApy.
const isRedirectedToVault = (campaign, vault) =>
  (campaign.params?.hooks || []).some(
    (hook) => hook.recipient?.toLowerCase() === vault
  );

// Passed to addMerklRewardApy as its opportunity filter. The helper only
// filters whole opportunities, so the redirected campaigns are removed from
// the opportunity in place and its other campaigns still count. Without a
// per-campaign APR left to count, the opportunity APR cannot be split and the
// opportunity is dropped.
function dropRedirectedCampaigns(opportunity) {
  const vault = opportunity.identifier.toLowerCase();
  const redirected = new Set(
    (opportunity.campaigns || [])
      .filter((campaign) => isRedirectedToVault(campaign, vault))
      .map((campaign) => String(campaign.campaignId))
  );
  if (!redirected.size) return true;

  const keep = (campaignId) => !redirected.has(String(campaignId));
  const aprBreakdowns = (opportunity.aprRecord?.breakdowns || []).filter((x) =>
    keep(x.identifier)
  );
  if (!aprBreakdowns.some((x) => x.type === 'CAMPAIGN')) return false;

  opportunity.aprRecord.breakdowns = aprBreakdowns;
  opportunity.campaigns = opportunity.campaigns.filter((campaign) =>
    keep(campaign.campaignId)
  );
  if (opportunity.rewardsRecord?.breakdowns) {
    opportunity.rewardsRecord.breakdowns =
      opportunity.rewardsRecord.breakdowns.filter((x) =>
        keep(x.onChainCampaignId)
      );
  }
  return true;
}

// rewardsApy and vestingApy from the API are paid in the vault asset. Merkl
// campaigns paid to depositors are separate rewards the API does not report,
// so they are added on top with their own reward tokens.
function withRewards(pool, vault) {
  const merklApy = pool.apyReward || 0;
  const apiApy = toNumber(vault.rewardsApy) + toNumber(vault.vestingApy);
  const rewardTokens = [
    ...new Set([
      ...(apiApy > 0 ? [vault.assetAddress] : []),
      ...(merklApy > 0 ? pool.rewardTokens || [] : []),
    ]),
  ];
  const { rewardTokens: _merklTokens, ...rest } = pool;

  return {
    ...rest,
    apyReward: apiApy + merklApy,
    ...(rewardTokens.length > 0 && { rewardTokens }),
  };
}

const apy = async () => {
  const { data } = await axios.get(FUSION_API_URL);
  // API may list the same vault address more than once; keep the first entry
  const seen = new Set();

  const vaults = data.vaults
    .filter((vault) => vault.chainId in CHAIN_BY_ID)
    // vaults not open for public deposits (whitelist only) are not listed;
    // a missing or null publicDepositOpened is treated as not public
    .filter((vault) => vault.publicDepositOpened === true)
    .filter((vault) => {
      const address = vault.address.toLowerCase();
      if (seen.has(address)) return false;
      seen.add(address);
      return true;
    });

  const tvlUsdByVault = {};
  for (const chain of new Set(
    vaults.map((vault) => CHAIN_BY_ID[vault.chainId])
  )) {
    const addresses = vaults
      .filter((vault) => CHAIN_BY_ID[vault.chainId] === chain)
      .map((vault) => vault.address);
    Object.assign(tvlUsdByVault, await getTvlUsdByVault(chain, addresses));
  }

  const pools = await addMerklRewardApy(
    vaults.map((vault) =>
      buildPool(vault, tvlUsdByVault[vault.address.toLowerCase()])
    ),
    MERKL_PROTOCOL_ID,
    undefined,
    dropRedirectedCampaigns
  );

  return pools.map((pool, i) => withRewards(pool, vaults[i]));
};

module.exports = {
  protocolId: '5145',
  timetravel: false,
  apy,
};
