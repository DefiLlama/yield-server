// TODO: temporary cache-bypass on pro coins requests; remove once coins-api caps
// staleness (Cache-Control) -- edge colos were replaying expired
// /prices/current copies. Applied to the complete path at request time, so a
// caller appending to the URL afterwards can't corrupt it.
const withCacheBust = (path) =>
  process.env.DL_API_KEY
    ? `${path}${path.includes('?') ? '&' : '?'}cachebust=${Date.now()}`
    : path;

// path is the pro-api path from api-docs: /api/protocols, /coins/prices/current/<coins>,
// /stablecoins/stablecoins. With DL_API_KEY it goes to pro-api (coins paths cache-busted);
// without one (adapter CI) to the matching free host. Own module so exclude.js doesn't
// bundle adaptors/utils.
const proUrl = (path) => {
  const m = path.match(/^\/(api|coins|stablecoins)(\/.*)$/);
  if (!m) throw new Error(`proUrl: expected /api, /coins or /stablecoins path, got ${path}`);
  const key = process.env.DL_API_KEY;
  if (!key) return `https://${m[1]}.llama.fi${m[2]}`;
  return `https://pro-api.llama.fi/${key}${m[1] === 'coins' ? withCacheBust(path) : path}`;
};

// Pro URLs carry DL_API_KEY in the path; strip it from anything logged or stored.
const redactKey = (text) => {
  const key = process.env.DL_API_KEY;
  return key ? String(text).split(key).join('<key>') : String(text);
};

module.exports = { proUrl, withCacheBust, redactKey };

// self-check: node src/utils/llamaApi.js
if (require.main === module) {
  const assert = require('assert');
  delete process.env.DL_API_KEY;
  assert.strictEqual(proUrl('/api/config/yields?a=1'), 'https://api.llama.fi/config/yields?a=1');
  assert.strictEqual(proUrl('/coins/prices/current/a,b'), 'https://coins.llama.fi/prices/current/a,b');
  assert.throws(() => proUrl('https://api.llama.fi/protocols'));
  process.env.DL_API_KEY = 'K3Y';
  assert.strictEqual(proUrl('/stablecoins/rates'), 'https://pro-api.llama.fi/K3Y/stablecoins/rates');
  assert.match(proUrl('/coins/prices/current/a?x=1'), /^https:\/\/pro-api\.llama\.fi\/K3Y\/coins\/prices\/current\/a\?x=1&cachebust=\d+$/);
  assert.strictEqual(redactKey(`GET ${proUrl('/api/protocols')} 429`), 'GET https://pro-api.llama.fi/<key>/api/protocols 429');
  console.log('ok');
}
