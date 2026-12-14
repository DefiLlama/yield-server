const axios = require('axios');

const PAGE_SIZE = 100;
const PREVIEW_REQUEST_BUDGET = 300;
const MIN_VAULT_TVL_USD = 10_000;
const CONCURRENCY = 4;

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

async function mapBatches(items, mapper) {
  const rows = [];
  for (let i = 0; i < items.length; i += CONCURRENCY) {
    rows.push(...(await Promise.all(items.slice(i, i + CONCURRENCY).map(mapper))));
  }
  return rows.filter(Boolean);
}

function createRestReader(apiKey) {
  const client = axios.create({
    baseURL: apiKey ? 'https://private.api.morpho.org' : 'https://api.morpho.org',
    headers: { accept: 'application/json', ...(apiKey && { 'x-api-key': apiKey }) },
    timeout: 15000,
    maxRedirects: 0,
  });
  let requests = 0;

  async function get(path, params, { allowNotFound = false } = {}) {
    if (++requests > PREVIEW_REQUEST_BUDGET) {
      throw new Error('Morpho REST preview request budget exhausted; select fewer chains');
    }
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
      const page = await get(path, { ...params, limit: PAGE_SIZE, cursor });
      if (!Array.isArray(page.data) || !Object.hasOwn(page, 'cursor')) {
        throw new Error(`Invalid Morpho REST page from ${path}`);
      }
      rows.push(...page.data);
      cursor = page.cursor;
      if (cursor && seen.has(cursor)) throw new Error(`Repeated Morpho REST cursor from ${path}`);
      if (cursor) seen.add(cursor);
    } while (cursor);
    return rows;
  }

  const tokens = new Map();
  function token(chainId, address) {
    const selector = `${chainId}:${address.toLowerCase()}`;
    if (!tokens.has(selector)) {
      const path = `/v0/tokens/${selector}`;
      tokens.set(selector, Promise.all([
        get(path, undefined, { allowNotFound: true }),
        get(`${path}/price`, undefined, { allowNotFound: true }),
      ]).then(([metadata, price]) => ({
        address,
        decimals: metadata?.data?.decimals,
        price: price?.data?.price,
      })));
    }
    return tokens.get(selector);
  }

  async function market(row) {
    if (!row.collateral_asset?.symbol) return null;
    const path = `/v0/blue/markets/${row.chain_id}:${row.market_id}`;
    const [history, liquidity] = await Promise.all([
      get(`${path}/state/history`, { lookback: 'one_day' }),
      get(`${path}/liquidity`),
    ]);
    const latest = history.data.reduce(
      (result, point) => point.total_collateral_assets != null &&
        (!result || point.timestamp > result.timestamp) ? point : result,
      null
    );
    const collateral = marketAsset(row.collateral_asset);
    const collateralAssetsUsd = usd(
      latest?.total_collateral_assets,
      collateral.decimals,
      collateral.price.usd
    );
    if (collateralAssetsUsd == null) return null;

    return {
      uniqueKey: row.market_id,
      lltv: row.lltv_wad,
      loanAsset: marketAsset(row.loan_asset),
      collateralAsset: collateral,
      reallocatableLiquidityAssets: liquidity.data.reallocatable_liquidity,
      // TODO: Use current collateral, market warnings and reward-adjusted borrow APY
      // with reward tokens once a supported REST response serves them.
      state: {
        collateralAssetsUsd,
        borrowApy: row.borrow_apy,
        supplyAssetsUsd: row.supply_assets_usd,
        borrowAssetsUsd: row.outstanding_loans_usd,
        liquidityAssetsUsd: row.liquidity_assets_usd,
      },
    };
  }

  async function vault(row, isV2) {
    const selector = `${row.chain_id}:${row.vault_address}`;
    const path = isV2 ? `/v1/vaults-v2/${selector}` : `/v0/vaults-v1/${selector}`;
    const [asset, state] = await Promise.all([
      token(row.chain_id, row.asset_address),
      get(`${path}/state`),
    ]);
    const totalAssetsUsd = usd(state.data.total_assets, asset.decimals, asset.price);
    if (totalAssetsUsd == null || totalAssetsUsd < MIN_VAULT_TVL_USD) return null;

    const [daily, allocations] = await Promise.all([
      get(`${path}/apy-averages`, { lookback: 'one_day' }),
      isV2 ? get(`/v0/vaults-v2/${selector}/allocations`) : null,
    ]);
    const vault = {
      address: row.vault_address,
      symbol: row.symbol,
      asset,
    };

    // TODO: Restore vault listing/warnings (including frozen status), native rewards
    // and rewards-inclusive one-day APY before enabling the scheduled feed.
    return isV2
      ? {
          ...vault,
          totalAssetsUsd,
          baseApyDay: daily.data.apy,
          adapterKinds: allocations.data.allocations.map((entry) => entry.adapter_kind),
        }
      : {
          ...vault,
          state: {
            totalAssets: state.data.total_assets,
            totalSupply: state.data.total_supply,
            totalAssetsUsd,
            baseApyDay: daily.data.apy,
          },
        };
  }

  async function fetchChainData(chainId) {
    const chain = { chain_ids: chainId };
    const markets = await list('/markets/blue/markets', {
      ...chain,
      listed: true,
      sort_by: 'supply_assets_usd',
      sort_direction: 'desc',
    });
    const vaultsV1 = await list('/v0/vaults-v1', chain);
    const vaultsV2 = await list('/v0/vaults-v2', chain);
    return {
      borrow: await mapBatches(markets, market),
      earnV1: await mapBatches(vaultsV1, (row) => vault(row, false)),
      earnV2: await mapBatches(vaultsV2, (row) => vault(row, true)),
    };
  }

  return { fetchChainData };
}

module.exports = { createRestReader };
