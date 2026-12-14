const axios = require('axios');
const { createRestReader } = require('./rest');

jest.mock('axios');

const addr = '0x0000000000000000000000000000000000000001';
const market = '0x' + '01'.repeat(32);
const vaultRow = { chain_id: 137, vault_address: addr, asset_address: addr };

test('follows market cursors, prices indexed collateral and enforces the vault floor', async () => {
  const path = `/v0/blue/markets/137:${market}`;
  const row = {
    chain_id: 137,
    market_id: market,
    lltv_wad: '860000000000000000',
    collateral_asset: { address: addr, symbol: 'USDC', decimals: 6, price_usd: 2 },
  };
  const get = jest.fn(async (url, { params }) => {
    if (url === '/markets/blue/markets') {
      expect(params).toMatchObject({ chain_ids: 137, listed: true });
      return params.cursor
        ? { data: { data: [row], cursor: null } }
        : { data: { data: [], cursor: 'next' } };
    }
    const responses = {
      '/v0/vaults-v1': { data: [vaultRow], cursor: null },
      '/v0/vaults-v2': { data: [vaultRow], cursor: null },
      [`${path}/state/history`]: { data: [
        { timestamp: 1, total_collateral_assets: '1000000' },
        { timestamp: 3, total_collateral_assets: null },
        { timestamp: 2, total_collateral_assets: '3000000' },
      ] },
      [`${path}/liquidity`]: { data: { reallocatable_liquidity: '500' } },
      [`/v0/tokens/137:${addr}`]: { data: { decimals: 6 } },
      [`/v0/tokens/137:${addr}/price`]: { data: { price: 2 } },
      [`/v0/vaults-v1/137:${addr}/state`]: { data: { total_assets: '4999999999' } },
      [`/v1/vaults-v2/137:${addr}/state`]: { data: { total_assets: '5000000000' } },
      [`/v1/vaults-v2/137:${addr}/apy-averages`]: { data: { apy: 0.03 } },
      [`/v0/vaults-v2/137:${addr}/allocations`]: {
        data: { allocations: [{ adapter_kind: 'morpho_market_v1_v2' }] },
      },
    };
    if (!Object.hasOwn(responses, url)) throw new Error('Unexpected request');
    return { data: responses[url] };
  });
  axios.create.mockReturnValue({ get });
  const { borrow, earnV1, earnV2 } = await createRestReader().fetchChainData(137);
  expect(axios.create).toHaveBeenLastCalledWith(expect.objectContaining({
    baseURL: 'https://api.morpho.org',
    headers: { accept: 'application/json' },
  }));
  expect(borrow).toMatchObject([{
    uniqueKey: market,
    reallocatableLiquidityAssets: '500',
    state: { collateralAssetsUsd: 6 },
  }]);
  expect(earnV1).toEqual([]);
  expect(earnV2).toMatchObject([{
    totalAssetsUsd: 10000,
    baseApyDay: 0.03,
    adapterKinds: ['morpho_market_v1_v2'],
  }]);
  expect(get.mock.calls.filter(([url]) => url === `/v0/tokens/137:${addr}/price`)).toHaveLength(1);
});

test('uses private credentials only on the private host and reports failures without the key', async () => {
  const get = jest.fn().mockRejectedValue({
    message: 'preview-key',
    response: { status: 429 },
  });
  axios.create.mockReturnValue({ get });
  await expect(createRestReader('preview-key').fetchChainData(137))
    .rejects.toThrow('Morpho REST GET /markets/blue/markets failed (429)');
  expect(axios.create).toHaveBeenLastCalledWith(expect.objectContaining({
    baseURL: 'https://private.api.morpho.org',
    headers: { accept: 'application/json', 'x-api-key': 'preview-key' },
    maxRedirects: 0,
  }));
});

test('refuses to replace the scheduled feed without an explicit preview scope', async () => {
  const { apy } = require('./index');
  const chains = process.env.MORPHO_REST_PREVIEW_CHAINS;
  delete process.env.MORPHO_REST_PREVIEW_CHAINS;
  try {
    await expect(apy()).rejects.toThrow('Morpho REST parity is incomplete');
  } finally {
    if (chains !== undefined) process.env.MORPHO_REST_PREVIEW_CHAINS = chains;
  }
});
