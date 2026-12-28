const { networks, chainAliases } = require('./config');
const {
  merklGet,
  getCampaignAprBreakdowns,
  getRewardApr,
  isNonTokenReward,
} = require('./merkl-client');

const { formatChain } = require('../utils');

// Adapters call this with either the raw chain key or its formatChain name
// (`bsc` or `Binance`, `optimism` or `OP Mainnet`), so index both.
const getChainAliases = (canonical) => {
  const aliases = chainAliases[canonical] || [canonical];
  return [
    ...new Set([
      ...aliases,
      ...aliases.map((alias) => formatChain(alias).toLowerCase()),
    ]),
  ];
};

// Merkl exposes an `action` per opportunity: BORROW, LEND, POOL, HOLD, DROP.
// BORROW campaigns reward borrowers (→ apyRewardBorrow); everything else
// rewards holders/suppliers/LPs (→ apyReward). MORPHOCOLLATERAL campaigns score
// deposited collateral and need no borrow, but Merkl labels most of them BORROW
// (some LEND), so they always count as supply.
const isBorrowAction = (opportunity) =>
  opportunity.action === 'BORROW' && opportunity.type !== 'MORPHOCOLLATERAL';

// Merkl spawns a sub-campaign for every forwarder it recognises (Curve gauges,
// Pendle SY/LP/YT, vault wrappers) and lists each one as its own opportunity
// with its own APR. A sub-campaign re-reports a slice of its parent's budget,
// so a pool must not count a campaign together with one of its ancestors.
// Sibling sub-campaigns are distinct slices and do add up.
const ancestorsOf = (campaign, campaignsById) => {
  const ancestors = new Set();
  let parentId = campaign.parentCampaignId;
  while (parentId != null && !ancestors.has(String(parentId))) {
    ancestors.add(String(parentId));
    parentId = campaignsById[String(parentId)]?.parentCampaignId;
  }
  if (campaign.rootCampaignId != null) {
    ancestors.add(String(campaign.rootCampaignId));
  }
  return ancestors;
};

const toContributions = (opportunity, campaignsById) => {
  const byCampaignId = Object.fromEntries(
    (opportunity.campaigns || []).map((c) => [String(c.campaignId), c])
  );
  const breakdowns = getCampaignAprBreakdowns(opportunity);
  if (!breakdowns.length) {
    const apr = getRewardApr(opportunity);
    return apr > 0
      ? [{ id: `opportunity:${opportunity.id}`, ancestors: new Set(), apr }]
      : [];
  }
  return breakdowns.map(({ campaignId, apr }) => {
    const campaign = byCampaignId[String(campaignId)];
    return {
      id: campaign ? String(campaign.id) : `campaign:${campaignId}`,
      ancestors: campaign ? ancestorsOf(campaign, campaignsById) : new Set(),
      apr,
    };
  });
};

const toCandidate = (opportunity, campaignsById) => ({
  isBorrow: isBorrowAction(opportunity),
  rewardTokens: [
    ...new Set(
      opportunity.rewardsRecord?.breakdowns
        ?.filter((x) => !isNonTokenReward(x.token))
        .map((x) => x.token?.address)
        .filter(Boolean) || []
    ),
  ],
  contributions: toContributions(opportunity, campaignsById),
});

// Token-address matching exists for adapters keyed on a receipt token (an
// aToken, a vault share) whose Merkl identifier is a market hash. POOL
// campaigns list their LP's constituent tokens instead, which a constituent
// holder does not earn, so those only ever match by identifier.
const positionTokens = (opportunity, candidate) => {
  if (candidate.isBorrow || opportunity.action === 'POOL') return [];
  const id = opportunity.identifier.toLowerCase();
  return [
    ...new Set(
      (opportunity.tokens || [])
        .map((t) => t?.address?.toLowerCase())
        .filter((addr) => addr && addr !== id)
    ),
  ];
};

// Each campaign counts once per pool. A campaign is skipped when one of its
// ancestors is already counted, and it evicts any already-counted descendant.
const resolveRewards = (candidates) => {
  const chosen = new Map();
  for (const candidate of candidates) {
    for (const contribution of candidate.contributions) {
      if (chosen.has(contribution.id)) continue;
      if ([...contribution.ancestors].some((id) => chosen.has(id))) continue;
      for (const [id, existing] of chosen) {
        if (existing.ancestors.has(contribution.id)) chosen.delete(id);
      }
      chosen.set(contribution.id, { ...contribution, candidate });
    }
  }
  const entry = { rewardTokens: [] };
  for (const { apr, candidate } of chosen.values()) {
    const field = candidate.isBorrow ? 'apyRewardBorrow' : 'apyReward';
    entry[field] = (entry[field] || 0) + apr;
    entry.rewardTokens.push(...candidate.rewardTokens);
  }
  entry.rewardTokens = [...new Set(entry.rewardTokens)];
  return entry;
};

// A campaign that pays reward tokens the pool does not already list cannot be
// the reward the adapter counted itself, so it is additional yield rather than
// a duplicate. Overlapping tokens mean the adapter's own source already counts
// the campaign (stake-dao-yield reports the Merkl token in its API apr), and
// with no tokens on either side there is nothing to tell the two apart, so
// both of those keep being skipped.
const paysOtherRewardTokens = (pool, merklRewards) => {
  const own = new Set(
    (pool.rewardTokens || []).map((token) => token.toLowerCase())
  );
  if (!own.size || !merklRewards.rewardTokens.length) return false;
  return !merklRewards.rewardTokens.some((token) =>
    own.has(token.toLowerCase())
  );
};

const PAGE_SIZE = 100;
const MAX_PAGES = 50;

const fetchLiveOpportunities = async (protocolId) => {
  const opportunities = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await merklGet('/v4/opportunities', {
      params: {
        mainProtocolId: protocolId,
        status: 'LIVE',
        campaigns: true,
        items: PAGE_SIZE,
        page,
      },
    });
    if (!Array.isArray(data) || !data.length) break;
    opportunities.push(...data);
    if (data.length < PAGE_SIZE) break;
  }
  return opportunities;
};

// `addDisjointRewards` is for callers whose own reward source never includes
// Merkl: their apyReward is a different stream, so a matched campaign adds to
// it instead of being dropped. Callers whose apy already carries Merkl rewards
// (pendle-v2 has them inside the Pendle API's aggregatedApy) must leave it off.
exports.addMerklRewardApy = async (
  pools,
  protocolId,
  poolAddressGetter,
  opportunityFilter,
  { addDisjointRewards = false } = {}
) => {
  try {
    let opportunities;
    try {
      opportunities = await fetchLiveOpportunities(protocolId);
    } catch (err) {
      console.log(`failed to fetch Merkl data for ${protocolId}: ${err}`);
      return pools;
    }

    const byIdentifier = {};
    const byPositionToken = {};
    for (const canonical of Object.values(networks)) {
      for (const alias of getChainAliases(canonical)) {
        byIdentifier[alias] = {};
        byPositionToken[alias] = {};
      }
    }

    const campaignsById = Object.fromEntries(
      opportunities.flatMap((o) =>
        (o.campaigns || []).map((c) => [String(c.id), c])
      )
    );

    for (const opportunity of opportunities) {
      const canonical = networks[opportunity.chainId];
      if (!canonical) continue;
      if (opportunityFilter && !opportunityFilter(opportunity)) continue;

      const candidate = toCandidate(opportunity, campaignsById);
      const id = opportunity.identifier.toLowerCase();
      const tokens = positionTokens(opportunity, candidate);
      for (const alias of getChainAliases(canonical)) {
        (byIdentifier[alias][id] ||= []).push(candidate);
        for (const addr of tokens) {
          (byPositionToken[alias][addr] ||= []).push(candidate);
        }
      }
    }

    return pools.map((pool) => {
      const poolAddress = (
        poolAddressGetter ? poolAddressGetter(pool) : pool.pool
      ).toLowerCase();
      const chain = pool.chain.toLowerCase();
      // An identifier match is positive evidence the pool is the rewarded
      // position; a token-address match is a guess, so it only fills in when
      // nothing is identified by the address.
      const candidates =
        byIdentifier[chain]?.[poolAddress] ||
        byPositionToken[chain]?.[poolAddress];
      if (!candidates) return pool;

      const merklRewards = resolveRewards(candidates);
      const addsOnTop =
        addDisjointRewards && paysOtherRewardTokens(pool, merklRewards);
      const updated = { ...pool };
      let changed = false;

      if (merklRewards.apyReward > 0 && (!pool.apyReward || addsOnTop)) {
        updated.apyReward = (pool.apyReward || 0) + merklRewards.apyReward;
        changed = true;
      }
      if (
        merklRewards.apyRewardBorrow > 0 &&
        (!pool.apyRewardBorrow || addsOnTop)
      ) {
        updated.apyRewardBorrow =
          (pool.apyRewardBorrow || 0) + merklRewards.apyRewardBorrow;
        changed = true;
      }
      if (changed && merklRewards.rewardTokens.length) {
        updated.rewardTokens = [
          ...new Set([
            ...(pool.rewardTokens || []),
            ...merklRewards.rewardTokens,
          ]),
        ];
      }

      if (
        !changed &&
        ((merklRewards.apyReward > 0 && pool.apyReward) ||
          (merklRewards.apyRewardBorrow > 0 && pool.apyRewardBorrow))
      ) {
        console.log('pool already has matching apy reward field(s)', pool.pool);
      }
      return changed ? updated : pool;
    });
  } catch (err) {
    console.log(`Failed to add Merkl reward apy to ${protocolId}: ${err}`);
    return pools;
  }
};
