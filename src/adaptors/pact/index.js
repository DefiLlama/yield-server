const utils = require('../utils');

const API = 'https://api.pact.fi/api/internal/pools_details/all';
const MIN_TVL_USD = 10000;

// DefiLlama uses '1' for native ALGO (ASA id 0).
const tokenId = (id) => (String(id) === '0' ? '1' : String(id));

const apy = async () => {
  const pools = await utils.getData(API);

  return pools
    .filter((p) => {
      const tvl = Number(p.tvl_usd);
      // same wash-trading rule as Pact's fees adapter
      const wash = tvl < 1e6 && Number(p.volume_24h_usd) > 10 * tvl;
      return !p.is_deprecated && tvl >= MIN_TVL_USD && !wash;
    })
    .map((p) => {
      const lpToken = String(p.liquidity_asset?.on_chain_id ?? '0');
      return {
        pool: `${p.on_chain_id}-algorand`,
        chain: utils.formatChain('algorand'),
        project: 'pact',
        symbol: p.assets.map((a) => a.unit_name || a.name).join('-'),
        tvlUsd: Number(p.tvl_usd),
        // fee_usd_24h is already net of the protocol's share of the swap fee
        apyBase: (Number(p.fee_usd_24h) * 365 * 100) / Number(p.tvl_usd),
        underlyingTokens: p.assets.map((a) => tokenId(a.on_chain_id)),
        // concentrated-liquidity positions have no fungible LP token
        token: lpToken === '0' ? null : lpToken,
        poolMeta: `${p.fee_bps / 100}% fee${
          p.pool_type === 'CLAMM' ? ', concentrated' : ''
        }`,
        url: `https://app.pact.fi/pool/${p.on_chain_id}`,
      };
    })
    .filter(utils.keepFinite);
};

module.exports = {
  protocolId: '1468',
  timetravel: false,
  apy,
};
