const assert = require('node:assert/strict');
const test = require('node:test');
const utils = require('../utils');

test('BigTech’s last TVL sample stays at 13:20 UTC on November 27', async (t) => {
  const end = Date.parse('2026-11-27T13:30:00Z');
  const bucket = 600000;
  const bigTech = 'Eyf6zRCBt98kEYoRUr1ZhgkHA1FjEkDC2ot4ySnvWMKq';
  const pool = (poolAddress) => ({ poolAddress, tokens: [] });
  t.mock.method(utils, 'getData', async (url) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith('/pools')) {
      return { data: [pool(bigTech), pool('other')], hasMore: false };
    }
    const address = searchParams.get('pool');
    if (address === 'all') {
      return {
        points: Array.from({ length: 144 }, (_, i) => ({
          t: end - (i + 1) * bucket,
          v: 0,
        })),
      };
    }
    if (pathname.endsWith('/tvl')) {
      return {
        points:
          address === bigTech
            ? [{ t: end - bucket, v: 14441.358677550283 }]
            : [{ t: end, v: 10000 }],
      };
    }
    return {
      points: [
        { t: end - bucket, v: 1 },
        { t: end, v: 100 },
      ],
    };
  });

  const { apy } = require('./index');
  const rows = await apy(end / 1000);
  assert.deepEqual(
    rows.map((p) => p.pool),
    ['other']
  );
  assert.equal(rows[0].volumeUsd1d, 1);
  assert.equal(rows[0].apyBase, 100 * Math.expm1(365 * Math.log1p(1 / 10000)));
  assert.deepEqual(await apy(end / 1000 + 1), []);
});
