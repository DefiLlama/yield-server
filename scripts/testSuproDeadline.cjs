// node --test scripts/testSuproDeadline.cjs (Node 24). No network or credentials.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require.resolve('../src/adaptors/supro-finance');
const adapterRequire = require('node:module').createRequire(path);
const turn = () => new Promise((resolve) => setImmediate(resolve));
const key = 'bsc:0x55d398326f99059ff775485246999027b3197955';
const end = Date.UTC(2026, 1, 1);
const span = 30 * 86400;
const nav = {
  latest_pps: '1',
  window: {
    window_complete: true,
    days: 30,
    apy_basis: 'window',
    anchor: {
      source: 'settled_nav',
      settled_at: new Date(end - span * 1000).toISOString(),
      pps: '1.01',
    },
    span_seconds: span,
    end_settled_at: new Date(end).toISOString(),
  },
};

function fixture(t, stalled) {
  const calls = [];
  const signals = new Set();
  const pending = Promise.withResolvers();
  const values = {
    block: { block: 42, timestamp: end / 1000 },
    price: { data: { coins: { [key]: { price: 0.99 } } } },
    nav: { data: nav },
    totalAssets: '2000000000000000000000000',
    convertToAssets: '1000000000000000000',
    isTotalAssetsValid: true,
  };
  const get = (name) => {
    calls.push(name);
    return name === stalled ? pending.promise : values[name];
  };
  class ChainApi {
    constructor({ block }) {
      assert.equal(block, 42);
    }
    call({ abi }) {
      return get(abi.match(/totalAssets|convertToAssets|isTotalAssetsValid/)[0]);
    }
  }
  // Load the real adapter with isolated transports, including an SDK that
  // ignores cancellation and can settle after the caller has moved on.
  const mock = (id, exports) => {
    const target = adapterRequire.resolve(id);
    require.cache[target] = { loaded: true, exports };
    t.after(() => delete require.cache[target]);
  };
  mock('@defillama/sdk', {
    blocks: { getLatestBlock: () => get('block') },
    ChainApi,
  });
  mock('axios', {
    get(url, { signal }) {
      signals.add(signal);
      return get(url.includes('prices/current') ? 'price' : 'nav');
    },
  });
  mock('../utils', { proUrl: String, formatChain: String });
  const { apy } = require(path);
  t.after(() => delete require.cache[path]);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: end });
  t.mock.method(performance, 'now', () => Date.now() - end);
  return { apy, calls, signals, pending, values };
}

for (const stage of [
  'nav',
  'price',
  'block',
  'totalAssets',
  'convertToAssets',
  'isTotalAssetsValid',
]) {
  test(`deadline while waiting for ${stage}`, async (t) => {
    const { apy, calls, signals, pending, values } = fixture(t, stage);
    const result = assert.rejects(apy({ timeoutMs: 60_000 }), /timed out/);
    await turn();
    assert.ok(calls.includes(stage));
    assert.equal(signals.size, 1);
    const [signal] = signals;
    t.mock.timers.tick(14_999);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    await result;
    assert.ok(signal.aborted);
    const before = calls.slice();
    pending.resolve(values[stage]);
    await turn();
    assert.deepEqual(calls, before);
  });
}

test('both stages share the shorter worker budget; late rejection is handled', async (t) => {
  const { apy, pending, values, calls } = fixture(t, 'block');
  const late = Promise.withResolvers();
  values.totalAssets = late.promise;
  const result = assert.rejects(apy({ timeoutMs: 500 }), /timed out/);
  t.mock.timers.tick(400);
  pending.resolve(values.block);
  await turn();
  assert.ok(calls.includes('totalAssets'));
  t.mock.timers.tick(100);
  await result;
  late.reject(new Error('late SDK error'));
  await turn();
});

test('no time left means no requests', async (t) => {
  const { apy, calls } = fixture(t);
  await assert.rejects(apy({ timeoutMs: 0 }), /Insufficient time/);
  assert.deepEqual(calls, []);
});

test('early failure aborts in-flight HTTP and clears the timer', async (t) => {
  const { apy, pending, signals, values } = fixture(t, 'price');
  const clear = t.mock.method(global, 'clearTimeout');
  values.block = Promise.reject(new Error('block unavailable'));
  await assert.rejects(apy(), /block unavailable/);
  assert.ok([...signals][0].aborted);
  assert.equal(clear.mock.callCount(), 1);
  pending.reject(new Error('cancelled'));
  await turn();
});

test('a delayed timer callback cannot allow another stage', async (t) => {
  const { apy, pending, values, calls } = fixture(t, 'price');
  const result = assert.rejects(apy(), /timed out/);
  t.mock.timers.setTime(end + 15_001);
  pending.resolve(values.price);
  await result;
  assert.equal(calls.length, 3);
});

test('timely observation keeps signed NAV returns and uses the USDT price', async (t) => {
  const { apy } = fixture(t);
  const rows = await apy();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tvlUsd, 1_980_000);
  assert.equal(rows[0].apy, (Math.pow(1 / 1.01, 365 / 30) - 1) * 100);
});
