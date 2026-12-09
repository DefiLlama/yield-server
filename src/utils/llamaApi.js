// Free DefiLlama URL -> pro-api with DL_API_KEY: https://coins.llama.fi/prices/... becomes
// https://pro-api.llama.fi/<key>/coins/prices/... (pro-api forwards each section to its free host).
// Without a key (adapter CI) the free URL is returned unchanged.
// Own module so exclude.js (bundled into light lambdas) doesn't pull in adaptors/utils.
exports.proUrl = (url) => {
  const key = process.env.DL_API_KEY;
  return key
    ? url.replace(
        /^https:\/\/(api|coins|stablecoins)\.llama\.fi\//,
        `https://pro-api.llama.fi/${key}/$1/`
      )
    : url;
};
