const axios = require('axios');
const utils = require('../utils');

const PAGE_SIZE = 100;
// Keep vaults down to the shared $1k storage floor: yield-server stores pools down to
// utils.MIN_TVL_USD and /pools applies its own $10k UI floor, so a vault that falls below
// $10k must still record its drop instead of freezing at its last above-floor value.
const MIN_VAULT_TVL_USD = utils.MIN_TVL_USD;
const CONCURRENCY = 4;

const RED_WARNING_BLACKLIST = new Set([
  // Markets with sustained_low_liquidity.
  '1:0x0ff9c1f2b9cb037ecb14029cbacd3a94470458cf5c6884f09c46ae354765d789',
  '1:0x6a7e36eb088bd501d73f7ab4c5b8671358559341a78ce521c9e499dc0bc642b9',
  '1:0x9b966d26e14749cdf3be6fcf44ef404f1428b3c2f8c9e9a5172437e440597715',
  '1:0xa6bb1fa76ed380d7245bc56eb4fd35013342358130dd68f2b3b05c8123ea2444',
  '1:0xb5984309423c6816e422bec5fb98afa3854581f010f430e238bb1800373a15f9',
  '1:0xdbf4bc065d4e76f4505a523f2bba5e5ccdca94c16d67c3a6ff1dadbcbb26d4aa',
  '1:0xeb17955ea422baeddbfb0b8d8c9086c5be7a9cfdefb292119a102e981a30062e',
  '8453:0x3b450af515095f290141e7eefd11a57e30d44609b6c4f4192a1187e2125367af',
  '8453:0xcf5643451910c09d638088ab4e3ac84a932113fd15571eee615e2d93955116c1',
  '747474:0xc149387c455f7abf7a1f430ccc6639df55fcd366a2f5b055f611289ed1b8a956',
  '747474:0xd8a93a4cd16f843c385391e208a9a9f2fd75aedfcca05e4810e5fbfcaa6baec6',
  // Markets with bad_debt_unrealized.
  '1:0xae60b71b407e0517ead445b7113a7ffa07ea4a9379d526ade541a3e9ec777cb4',
  // Vault V1s with deposit_disabled.
  '1:0x2c25f6c25770ffec5959d34b94bf898865e5d6b1',
  '1:0x443df5eee3196e9b2dd77cabd3ea76c3dee8f9b2',
  '1:0x78fc2c2ed1a4cdb5402365934ae5648adad094d0',
  '1:0x833adaef212c5cd3f78906b44bbfb18258f238f0',
  '1:0xbeef346d7099865208ff331e4f648f4154ddaa05',
  '1:0xbeefff68cc520d68f82641eff84330c631e2490e',
  '1:0xc080f56504e0278828a403269db945f6c6d6e014',
  '8453:0x5a32099837d89e3a794a44fb131cbbad41f87a8c',
  '8453:0xbeef050a7485865a7a8d8ca0cc5f7536b7a3443e',
  '999:0x53a333e51e96fe288bc9add7cdc4b1ead2cd2ffa',
  '747474:0x1ecdc3f2b5e90bfb55ff45a7476ff98a8957388e',
  '130:0x38f4f3b6533de0023b9dcd04b02f93d36ad1f9f9',
  '130:0x830898200f0e8be8dc1c9a836f4ab29ecedf76eb',
  '137:0x781fb7f6d845e3be129289833b04d43aa8558c42',
  '137:0xf5c81d25ee174d83f1fd202ca94ae6070d073ccf',
  '137:0xfd06859a671c21497a2eb8c5e3fea48de924d6c8',
]);

const isBlacklisted = (chainId, id) =>
  Boolean(id) && RED_WARNING_BLACKLIST.has(`${chainId}:${id.toLowerCase()}`);

const usd = (raw, decimals, price) => {
  if (raw == null || decimals == null || price == null) return null;
  const amount = (Number(raw) / 10 ** decimals) * price;
  return Number.isFinite(amount) ? amount : null;
};

const marketAsset = (asset) =>
  asset && {
    address: asset.address,
    symbol: asset.symbol,
    decimals: asset.decimals,
    price: { usd: asset.price_usd },
  };

async function mapBatches(items, mapper, label) {
  const rows = [];
  let failed = 0;
  let firstError;
  for (let i = 0; i < items.length; i += CONCURRENCY) {
    const results = await Promise.allSettled(
      items.slice(i, i + CONCURRENCY).map(mapper)
    );
    for (const result of results) {
      if (result.status === 'fulfilled') {
        if (result.value) rows.push(result.value);
      } else {
        failed++;
        if (!firstError) firstError = result.reason;
        console.error(`Morpho REST: skipping item in ${label}: ${result.reason?.message || result.reason}`);
      }
    }
  }
  if (items.length > 0 && failed === items.length) throw firstError;
  return rows;
}

function createRestReader(apiKey) {
  const key = apiKey?.trim() || undefined;
  const client = axios.create({
    baseURL: key ? 'https://private.api.morpho.org' : 'https://api.morpho.org',
    headers: { accept: 'application/json', ...(key && { 'x-api-key': key }) },
    timeout: 15000,
    maxRedirects: 0,
  });
  async function get(path, params, { allowNotFound = false } = {}) {
    try {
      return (await client.get(path, { params })).data;
    } catch (error) {
      const status = error.response?.status;
      if (allowNotFound && status === 404) return null;
      throw new Error(`Morpho REST GET ${path} failed (${status || error.code || 'network error'})`);
    }
  }

  async function list(path, params) {
    const rows = [];
    const seen = new Set();
    let cursor;
    do {
      try {
        const page = await get(path, { ...params, limit: PAGE_SIZE, cursor });
        if (!Array.isArray(page?.data) || !Object.hasOwn(page, 'cursor')) {
          throw new Error(`Invalid Morpho REST page from ${path}`);
        }
        if (page.cursor && seen.has(page.cursor)) {
          throw new Error(`Repeated Morpho REST cursor from ${path}`);
        }
        rows.push(...page.data);
        cursor = page.cursor;
        if (cursor) seen.add(cursor);
      } catch (error) {
        if (!rows.length) throw error;
        console.error(`Morpho REST: incomplete ${path} for chain ${params.chain_ids}: ${error.message}`);
        break;
      }
    } while (cursor);
    return rows;
  }

  const tokens = new Map();
  function token(chainId, address) {
    const selector = `${chainId}:${address.toLowerCase()}`;
    if (!tokens.has(selector)) {
      const path = `/v0/tokens/${selector}`;
      const pending = Promise.all([
        get(path, undefined, { allowNotFound: true }),
        get(`${path}/price`, undefined, { allowNotFound: true }),
      ])
        .then(([metadata, price]) => ({
          address,
          decimals: metadata?.data?.decimals,
          price: price?.data?.price,
        }))
        .catch((error) => {
          tokens.delete(selector);
          throw error;
        });
      tokens.set(selector, pending);
    }
    return tokens.get(selector);
  }

  async function market(row) {
    if (!row.collateral_asset?.symbol || isBlacklisted(row.chain_id, row.market_id)) return null;
    const path = `/v0/blue/markets/${row.chain_id}:${row.market_id}`;
    const collateral = marketAsset(row.collateral_asset);
    const loan = marketAsset(row.loan_asset);
    const [history, liquidity] = await Promise.all([
      collateral.price.usd == null
        ? null
        : get(`${path}/state/history`, { lookback: 'one_day' }, { allowNotFound: true }),
      loan?.price.usd == null
        ? null
        : get(`${path}/liquidity`, undefined, { allowNotFound: true }),
    ]);
    const latest = Array.isArray(history?.data)
      ? history.data.reduce(
          (result, point) => point?.total_collateral_assets != null &&
            (!result || point.timestamp > result.timestamp) ? point : result,
          null
        )
      : null;
    const collateralAssetsUsd = usd(
      latest?.total_collateral_assets,
      collateral.decimals,
      collateral.price.usd
    );
    const reallocatableLiquidityUsd = usd(
      liquidity?.data?.reallocatable_liquidity,
      loan?.decimals,
      loan?.price?.usd
    );

    return {
      uniqueKey: row.market_id,
      lltv: row.lltv_wad,
      loanAsset: loan,
      collateralAsset: collateral,
      state: {
        collateralAssetsUsd,
        borrowApy: row.borrow_apy,
        supplyAssetsUsd: row.supply_assets_usd,
        borrowAssetsUsd: row.outstanding_loans_usd,
        // Include Public Allocator V2 reallocation, not legacy Vault V1 liquidity.
        liquidityAssetsUsd: (row.liquidity_assets_usd ?? 0) + (reallocatableLiquidityUsd ?? 0),
      },
    };
  }

  async function vault(row, isV2) {
    if (!row.symbol || !row.asset_address || isBlacklisted(row.chain_id, row.vault_address)) {
      return null;
    }
    const selector = `${row.chain_id}:${row.vault_address}`;
    const path = isV2 ? `/v1/vaults-v2/${selector}` : `/v0/vaults-v1/${selector}`;
    const [asset, state] = await Promise.all([
      token(row.chain_id, row.asset_address),
      get(`${path}/state`, undefined, { allowNotFound: true }),
    ]);
    const totalAssetsUsd = usd(state?.data?.total_assets, asset.decimals, asset.price);
    if (totalAssetsUsd == null || totalAssetsUsd < MIN_VAULT_TVL_USD) return null;

    const [daily, allocations] = await Promise.all([
      get(`${path}/apy-averages`, { lookback: 'one_day' }, { allowNotFound: true }),
      isV2 ? get(`/v0/vaults-v2/${selector}/allocations`, undefined, { allowNotFound: true }) : null,
    ]);
    const vault = {
      address: row.vault_address,
      symbol: row.symbol,
      asset,
    };

    return isV2
      ? {
          ...vault,
          totalAssetsUsd,
          baseApyDay: daily?.data?.apy,
          adapterKinds: (allocations?.data?.allocations || []).map((entry) => entry.adapter_kind),
        }
      : {
          ...vault,
          state: {
            totalAssets: state?.data?.total_assets,
            totalSupply: state?.data?.total_supply,
            totalAssetsUsd,
            baseApyDay: daily?.data?.apy,
          },
        };
  }

  async function fetchChainData(chainId) {
    const chain = { chain_ids: chainId };
    const datasets = [
      ['borrow', '/markets/blue/markets', market, {
        listed: true,
        sort_by: 'supply_assets_usd',
        sort_direction: 'desc',
      }],
      ['earnV1', '/v0/vaults-v1', (row) => vault(row, false)],
      ['earnV2', '/v0/vaults-v2', (row) => vault(row, true)],
    ];
    const data = {};
    let failed = 0;
    for (const [key, path, mapper, params] of datasets) {
      try {
        data[key] = await mapBatches(
          await list(path, { ...chain, ...params }),
          mapper,
          `${path} for chain ${chainId}`
        );
      } catch (error) {
        console.error(`Morpho REST: skipping ${path} for chain ${chainId}: ${error.message}`);
        data[key] = [];
        failed++;
      }
    }
    if (failed === datasets.length) throw new Error(`All Morpho REST datasets failed for chain ${chainId}`);
    return data;
  }

  return { fetchChainData };
}

module.exports = { createRestReader };
