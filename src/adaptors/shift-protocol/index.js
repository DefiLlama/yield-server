const sdk = require('@defillama/sdk');
const utils = require('../utils');

const CHAIN = 'arbitrum';
const VAULT = '0x956bdd9c18b786b082fd50c52722d254f0cb6964';
const FEED = '0x4062c539d09a76d79e366f8c2a2e2f987ead1fe0';
const USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
const URL = 'https://app.shiftprotocol.xyz/';
const WEEK = 7 * 86400;
const LAST_ENTRY =
  'function getLastTvlEntries(uint256 count) view returns (tuple(uint256 value, uint256 timestamp, uint256 supplySnapshot)[])';
const LATEST_PERFORMANCE =
  'function latestPerformance() view returns (uint256 epoch, uint256 sharePrice, uint256 previousSharePrice, uint256 totalSupply, uint256 timestamp, uint256 hwm)';

// Allow an hour of keeper delay beyond the six-hour Ethereum and hourly Arc settlements.
const V2_VAULTS = [
  {
    name: 'risexUSDC',
    chain: 'ethereum',
    vault: '0x5f70e536190c15e5959dbfef2f2632e540da74cd',
    maxSnapshotAge: 7 * 3600,
    url: 'https://app.shiftprotocol.xyz/strategies/risex-usdc',
  },
  {
    name: 'extUSD v2',
    chain: 'arc',
    vault: '0x8e05816ffa5a3db090464ce5d95de608e48c3f7c',
    maxSnapshotAge: 2 * 3600,
    url: 'https://app.shiftprotocol.xyz/strategies/ext-usd-v2',
  },
];

// NAV and supply come from the same feed entry (USDC 6 decimals, shares 18).
// Posted fee dilution is included; points and unposted fees are excluded.
const sharePrice = (entry) =>
  (Number(entry.value) / Number(entry.supplySnapshot)) * 1e12;

const getLtLlpPool = async (timestamp) => {
  const blocks = await utils.getBlocksByTime(
    [timestamp, timestamp - WEEK],
    CHAIN
  );
  if (
    blocks.length !== 2 ||
    !blocks.every((block) => Number.isSafeInteger(block) && block > 0)
  )
    throw new Error('ltLLP: missing or invalid block height');
  const [[now], [then], { output: freshness }] = await Promise.all([
    ...blocks.map(
      async (block) =>
        (
          await sdk.api.abi.call({
            target: FEED,
            abi: LAST_ENTRY,
            params: [1],
            chain: CHAIN,
            block,
          })
        ).output
    ),
    sdk.api.abi.call({
      target: VAULT,
      abi: 'uint16:freshness',
      chain: CHAIN,
      block: blocks[0],
    }),
  ]);
  if (!now || !then) throw new Error('ltLLP: missing feed observation');
  const maxAge = Number(freshness);
  if (!Number.isSafeInteger(maxAge) || maxAge <= 0)
    throw new Error('ltLLP: invalid feed freshness limit');
  // Check each observation against its requested time, including time travel.
  for (const [entry, requestedAt] of [
    [now, timestamp],
    [then, timestamp - WEEK],
  ]) {
    const observedAt = Number(entry.timestamp);
    const age = requestedAt - observedAt;
    if (
      !Number.isSafeInteger(observedAt) ||
      observedAt <= 0 ||
      age < 0 ||
      age > maxAge
    )
      throw new Error('ltLLP: stale or future feed observation');
  }
  const current = sharePrice(now);
  const past = sharePrice(then);
  const elapsed = Number(now.timestamp) - Number(then.timestamp);
  const price = (await utils.getPrices([USDC], CHAIN)).pricesByAddress[USDC];
  if (
    ![current, past, elapsed, price].every(
      (value) => Number.isFinite(value) && value > 0
    )
  )
    throw new Error('ltLLP: invalid feed observation or USDC price');
  const apyBase = ((current / past) ** ((365 * 86400) / elapsed) - 1) * 100;
  if (!Number.isFinite(apyBase)) throw new Error('ltLLP: non-finite APY');

  return {
    pool: `${VAULT}-${CHAIN}`,
    chain: 'Arbitrum',
    project: 'shift-protocol',
    symbol: 'USDC',
    tvlUsd: (Number(now.value) / 1e6) * price,
    apyBase,
    pricePerShare: current,
    underlyingTokens: [USDC],
    token: VAULT,
    poolMeta: 'Lighter Vault',
    url: URL,
  };
};

const getApiAt = async (chain, timestamp) => {
  const [block] = await utils.getBlocksByTime([timestamp], chain);
  if (!Number.isSafeInteger(block) || block <= 0)
    throw new Error('missing or invalid block height');
  return new sdk.ChainApi({ chain, block });
};

const readSnapshot = (snapshot, requestedAt, maxAge) => {
  const timestamp = Number(snapshot.timestamp);
  const age = requestedAt - timestamp;
  const price = Number(snapshot.sharePrice);
  if (
    !Number.isSafeInteger(timestamp) ||
    timestamp <= 0 ||
    age < 0 ||
    age > maxAge ||
    !Number.isFinite(price) ||
    price <= 0 ||
    BigInt(snapshot.totalSupply) <= 0n
  ) {
    throw new Error('missing, stale or invalid settled share-price snapshot');
  }
  return { price, timestamp };
};

const getV2Pool = async (
  { name, chain, vault, maxSnapshotAge, url },
  timestamp
) => {
  const api = await getApiAt(chain, timestamp);
  const [performance, totalAssets, pendingAssets, asset, share, decimals] =
    await api.batchCall(
      [
        LATEST_PERFORMANCE,
        'uint256:totalAssets',
        'uint256:pendingDepositAssets',
        'address:asset',
        'address:share',
        'uint8:sharePriceDecimals',
      ].map((abi) => ({ target: vault, abi }))
    );
  const current = readSnapshot(performance, timestamp, maxSnapshotAge);
  const baselineTime = current.timestamp - WEEK;
  const priorApi = await getApiAt(chain, baselineTime);
  const baseline = readSnapshot(
    await priorApi.call({ target: vault, abi: LATEST_PERFORMANCE }),
    baselineTime,
    maxSnapshotAge
  );

  // Settled PPS already includes fees posted by the vault. Shift points and
  // partner points do not enter the return.
  const elapsed = current.timestamp - baseline.timestamp;
  const apyBase =
    ((current.price / baseline.price) ** ((365 * 86400) / elapsed) - 1) * 100;
  const underlyingToken = asset.toLowerCase();
  const token = share.toLowerCase();
  const priceKey = `${chain}:${underlyingToken}`;
  const prices = await utils.getPriceApiData(
    `/prices/historical/${timestamp}/${priceKey}`
  );
  const price = prices.coins[priceKey]?.price;
  const scale = 10 ** Number(decimals);
  // Settlement removes the pending assets when it mints shares counted by totalAssets.
  const tvlUsd =
    (Number(BigInt(totalAssets) + BigInt(pendingAssets)) / scale) * price;
  if (!Number.isFinite(tvlUsd) || price <= 0 || !Number.isFinite(apyBase))
    throw new Error('invalid vault TVL or base APY');

  return {
    pool: `${token}-${chain}`,
    chain: utils.formatChain(chain),
    project: 'shift-protocol',
    symbol: 'USDC',
    tvlUsd,
    apyBase,
    pricePerShare: current.price / scale,
    underlyingTokens: [underlyingToken],
    token,
    poolMeta: name,
    url,
  };
};

const apy = async (timestamp = Math.floor(Date.now() / 1000)) => {
  timestamp = Number(timestamp);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0)
    throw new Error('Shift Protocol: invalid requested timestamp');

  const results = await Promise.allSettled([
    getLtLlpPool(timestamp),
    ...V2_VAULTS.map((vault) => getV2Pool(vault, timestamp)),
  ]);
  const pools = [];
  const names = ['ltLLP', ...V2_VAULTS.map(({ name }) => name)];
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') pools.push(result.value);
    else
      console.warn(`Shift Protocol ${names[index]}: ${result.reason.message}`);
  });
  if (!pools.length)
    throw new AggregateError(
      results.map(({ reason }) => reason),
      'Shift Protocol: no valid yield pools'
    );
  return pools;
};

module.exports = { protocolId: '6901', timetravel: true, apy, url: URL };
