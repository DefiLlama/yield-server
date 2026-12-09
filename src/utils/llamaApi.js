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
