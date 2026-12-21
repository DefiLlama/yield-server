const axios = require('axios');
const { createRestReader } = require('./rest');

jest.mock('axios');

const addr = '0x0000000000000000000000000000000000000001';
const addr2 = '0x0000000000000000000000000000000000000002';
const market = '0x' + '01'.repeat(32);
const unpricedMarket = '0x' + '02'.repeat(32);
const vaultRow = { chain_id: 137, vault_address: addr, asset_address: addr, symbol: 'mUSDC' };

afterEach(() => jest.restoreAllMocks());

test('follows cursors, keeps unpriced markets, adds V2 liquidity and enforces the vault floor', async () => {
  const path = `/v0/blue/markets/137:${market}`;
  const row = {
    chain_id: 137,
    market_id: market,
    lltv_wad: '860000000000000000',
    liquidity_assets_usd: 20000,
    collateral_asset: { address: addr, symbol: 'USDC', decimals: 6, price_usd: 2 },
    loan_asset: { address: addr, symbol: 'USDC', decimals: 6, price_usd: 1.5 },
  };
  const unpriced = {
    ...row,
    market_id: unpricedMarket,
    collateral_asset: { ...row.collateral_asset, price_usd: null },
  };
  const blockedVault = {
    ...vaultRow,
    vault_address: '0x781FB7F6d845E3bE129289833b04d43Aa8558c42',
  };
  const get = jest.fn(async (url, { params }) => {
    if (url === '/markets/blue/markets') {
      expect(params).toMatchObject({ chain_ids: 137, listed: true });
      if (params.cursor === undefined) return { data: { data: [], cursor: 'next' } };
      expect(params.cursor).toBe('next');
      return { data: { data: [row, unpriced], cursor: null } };
    }
    const responses = {
      '/v0/vaults-v1': { data: [vaultRow, blockedVault], cursor: null },
      '/v0/vaults-v2': { data: [vaultRow], cursor: null },
      [`${path}/state/history`]: { data: [
        { timestamp: 1, total_collateral_assets: '1000000' },
        { timestamp: 3, total_collateral_assets: null },
        { timestamp: 2, total_collateral_assets: '3000000' },
      ] },
      [`${path}/liquidity`]: {
        data: { market_liquidity: '15000000000', reallocatable_liquidity: '4000000000' },
      },
      [`/v0/blue/markets/137:${unpricedMarket}/liquidity`]: {
        data: { reallocatable_liquidity: '0' },
      },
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
    state: { collateralAssetsUsd: 6, liquidityAssetsUsd: 26000 },
  }, {
    uniqueKey: unpricedMarket,
    state: { collateralAssetsUsd: null, liquidityAssetsUsd: 20000 },
  }]);
  expect(earnV1).toEqual([]);
  expect(earnV2).toMatchObject([{
    totalAssetsUsd: 10000,
    baseApyDay: 0.03,
    adapterKinds: ['morpho_market_v1_v2'],
  }]);
  expect(get.mock.calls.filter(([url]) => url === `/v0/tokens/137:${addr}/price`)).toHaveLength(1);
  expect(get.mock.calls.some(([url]) => url.includes(blockedVault.vault_address))).toBe(false);
});

test('uses private credentials only on the private host and reports failures without the key', async () => {
  const get = jest.fn().mockRejectedValue({
    message: 'preview-key',
    response: { status: 429 },
  });
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  axios.create.mockReturnValue({ get });
  await expect(createRestReader('preview-key').fetchChainData(137))
    .rejects.toThrow(/^All Morpho REST datasets failed for chain 137$/);
  expect(log).toHaveBeenCalledWith(
    'Morpho REST: skipping /markets/blue/markets for chain 137: Morpho REST GET /markets/blue/markets failed (429)'
  );
  expect(log.mock.calls.flat().join('\n')).not.toContain('preview-key');
  expect(axios.create).toHaveBeenLastCalledWith(expect.objectContaining({
    baseURL: 'https://private.api.morpho.org',
    headers: { accept: 'application/json', 'x-api-key': 'preview-key' },
    maxRedirects: 0,
  }));
});

test('runs all chains without a preview scope and preserves results across failures', async () => {
  jest.mock('../merkl/merkl-additional-reward', () => ({
    addMerklRewardApy: jest.fn(async (pools) => pools),
  }));
  const { apy } = require('./index');
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  const eth = {
    chain_id: 1,
    market_id: market,
    collateral_asset: { address: addr, symbol: 'USDC', decimals: 6 },
  };
  const blockedMarket = {
    ...eth,
    market_id: '0xb5984309423c6816e422bec5fb98afa3854581f010f430e238bb1800373a15f9',
  };
  const get = jest.fn(async (url, { params }) => {
    if (params.chain_ids === 8453 || (params.chain_ids === 1 && (params.cursor || url === '/v0/vaults-v2'))) {
      throw { response: { status: 503 } };
    }
    if (url === '/markets/blue/markets' && params.chain_ids === 1) {
      return { data: { data: [eth, blockedMarket], cursor: 'next' } };
    }
    return { data: { data: [], cursor: null } };
  });
  axios.create.mockReturnValue({ get });
  await expect(apy()).resolves.toMatchObject([{
    pool: `morpho-blue-${market}-ethereum`,
    tvlUsd: 0,
    apyBaseBorrow: 0,
    debtCeilingUsd: 0,
    ltv: undefined,
  }]);
  const marketListCalls = get.mock.calls.filter(([path]) => path === '/markets/blue/markets');
  expect(new Set(marketListCalls.map(([, { params }]) => params.chain_ids))).toEqual(
    new Set([1, 8453, 10, 999, 747474, 42161, 130, 137, 143, 480, 988, 4217, 4663, 5042, 196])
  );
  expect(log).toHaveBeenCalledWith(expect.stringContaining('incomplete /markets/blue/markets for chain 1:'));
  expect(log).toHaveBeenCalledWith(expect.stringContaining('skipping /v0/vaults-v2 for chain 1:'));
  expect(log).toHaveBeenCalledWith(expect.stringContaining('skipping base (chainId 8453):'));
});

test('keeps healthy items on single-item failure, retries uncached token errors, and skips symbol-less vaults', async () => {
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  let tokenAttempts = 0;
  const failingVault = { ...vaultRow, vault_address: addr };
  const healthyVault = { ...vaultRow, vault_address: addr2 };
  const symbollessVault = { chain_id: 137, vault_address: addr2, asset_address: addr, symbol: null };
  // Put healthyVault in a later batch so it retries token() after cache eviction.
  const paddedList = [failingVault, symbollessVault, symbollessVault, symbollessVault, healthyVault];
  const get = jest.fn(async (url) => {
    if (url === '/markets/blue/markets' || url === '/v0/vaults-v2') {
      return { data: { data: [], cursor: null } };
    }
    if (url === '/v0/vaults-v1') return { data: { data: paddedList, cursor: null } };
    if (url === `/v0/tokens/137:${addr}`) {
      tokenAttempts++;
      if (tokenAttempts === 1) throw { response: { status: 503 } };
      return { data: { data: { decimals: 6 } } };
    }
    if (url === `/v0/tokens/137:${addr}/price`) return { data: { data: { price: 2 } } };
    if (url === `/v0/vaults-v1/137:${addr}/state`) throw { response: { status: 500 } };
    if (url === `/v0/vaults-v1/137:${addr2}/state`) {
      return { data: { data: { total_assets: '5000000000', total_supply: '5000000000' } } };
    }
    if (url === `/v0/vaults-v1/137:${addr2}/apy-averages`) return { data: { data: { apy: 0.04 } } };
    throw new Error(`Unexpected request: ${url}`);
  });
  axios.create.mockReturnValue({ get });

  const { earnV1 } = await createRestReader().fetchChainData(137);
  expect(earnV1).toHaveLength(1);
  expect(earnV1[0]).toMatchObject({
    address: addr2,
    symbol: 'mUSDC',
    state: { totalAssetsUsd: 10000, baseApyDay: 0.04 },
  });
  expect(tokenAttempts).toBe(2);
  expect(log).toHaveBeenCalledWith(expect.stringContaining('skipping item in /v0/vaults-v1 for chain 137:'));
});
