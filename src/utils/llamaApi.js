// path is the pro-api path from api-docs: /api/protocols, /coins/prices/current/<coins>,
// /stablecoins/stablecoins. With DL_API_KEY it goes to pro-api; without one (adapter CI)
// to the matching free host. Own module so exclude.js doesn't bundle adaptors/utils.
exports.proUrl = (path) => {
  const m = path.match(/^\/(api|coins|stablecoins)(\/.*)$/);
  if (!m) throw new Error(`proUrl: expected /api, /coins or /stablecoins path, got ${path}`);
  const key = process.env.DL_API_KEY;
  return key
    ? `https://pro-api.llama.fi/${key}${path}`
    : `https://${m[1]}.llama.fi${m[2]}`;
};
