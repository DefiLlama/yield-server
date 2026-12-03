const utils = require('../utils');

const OSWAP_STATS_ENDPOINT = 'https://v2-stats.oswap.io/api/v1';
const LIQUIDITY_PROVIDER_ENDPOINT = 'https://liquidity.obyte.org';
const OBYTE_HUB_ENDPOINT = 'https://obyte.org/api';
const OSWAP_TOKEN_AA = 'OSWAP2243TPPVDCKVKNWDXEHS4YMSEGY'; //@see https://token.oswap.io/farming/all
const OSWAP_TOKEN_ASSET = 'sjQqIb3eWczrFXcVqhqETeuxmss+G1SO/OSjxNRBPtc=';
const OSWAP_TOKEN_DECIMALS = 9;
const OSWAP_TOKEN_YEAR_DAYS = 360;

const COMMON_DATA = { chain: 'Obyte', project: 'oswap-amm' };

// Obyte asset unit hashes (from Counterstake bridge API)
const OBYTE_ASSETS = {
  GBYTE: 'base',
  USDC: 'S/oCESzEO8G2hvQuI6HsyPr0foLfKwzs+GU73nO9H40=',
  WBTC: 'vApNsebTEPb3QDNNfyLsDB/iI5st9koMpAqvADzTw5A=',
  ETH: 'RF/ysZ/ZY4leyc3huUq1yFc0xTS0GdeFQu8RmXas4ys=',
  OUSD: '0IwAk71D5xFP0vTzwamKBwzad3I1ZUjZ1gdeB5OnfOg=',
  LINE: 'kNWO9R4/oiZ7m+3k4RgBxR2Lrdb/rtfIYB2XKVytCc0=',
  BUSD: 'Rqd8mi8+pOnlieU13G7RFFBJnY71D2/opd3ssaEcMZU=',
  BNB: 'AHVV8Um6AwHY9/nsX/YMZkWSBptWdn4g9aYVhNLcUWs=',
  MATIC: 'zN8X/+o3iXuhmfwNMVcI+pKRJmzLvFbrJ3yvjCHbRBE=',
  KUSDC: 'KMt8I2XieRnFOEn3xmDcKM6kkgS7RD7KkoWHVoL770I=',
  KUSDT: 'yuEojU0XlavWIdTSWlDWRXvBYaS2nLr/H6xaRDMTT5g=',
  KAVA: 'qJoRaemF/fTzn+f618vpvEl14oJ1GmqNnpGod9WH0Fk=',
};

function getUnderlyingTokensFromSymbol(symbol) {
  const parts = symbol.split('-');
  const tokens = parts.map((s) => OBYTE_ASSETS[s]).filter(Boolean);
  return tokens.length > 0 ? tokens : undefined;
}

const getRewardFeed = (url) =>
  utils.getData(url).catch((e) => {
    console.error(`oswap-amm: ${url} unavailable: ${e.message}`);
    return {};
  });

const hub = async (method, body) =>
  (await utils.getData(`${OBYTE_HUB_ENDPOINT}/${method}`, body)).data;

const getStateVars = (address, var_prefix) =>
  hub('get_aa_state_vars', { address, var_prefix });

const getOswapTokenValue = async (getter) =>
  (await hub('execute_getter', { address: OSWAP_TOKEN_AA, getter })).result;

const getFarmingAprs = async (tvlUsdByPool) => {
  const [{ state }, vars, priceInGbyte, inflationRate, stakersShare, prices] =
    await Promise.all([
      getStateVars(OSWAP_TOKEN_AA, 'state'),
      getStateVars(OSWAP_TOKEN_AA, 'pool_'),
      getOswapTokenValue('get_price'),
      getOswapTokenValue('get_inflation_rate'),
      getOswapTokenValue('get_stakers_share'),
      utils.getPriceApiData('/prices/current/coingecko:byteball'),
    ]);

  const lpEmissionsUsdPerYear =
    (state.supply / 10 ** OSWAP_TOKEN_DECIMALS) *
    inflationRate *
    (365 / OSWAP_TOKEN_YEAR_DAYS) *
    (1 - stakersShare) *
    priceInGbyte *
    prices.coins['coingecko:byteball'].price;

  const aprs = {};
  for (const [key, farm] of Object.entries(vars)) {
    const asset = key.slice('pool_'.length);
    const votes = vars[`pool_vps_${farm.group_key}`]?.[farm.asset_key];
    const staked = vars[`pool_asset_balance_${farm.asset_key}`];
    if (asset.includes('_') || farm.blacklisted || !votes || !staked) continue;

    const { joint } = await hub('get_joint', { unit: asset });
    const pool = joint.unit.authors[0].address;
    const { lp_shares } = await getStateVars(pool, 'lp_shares');
    const stakedUsd = (tvlUsdByPool[pool] * staked) / lp_shares.issued;
    if (!(stakedUsd > 0)) continue;

    aprs[pool] =
      ((lpEmissionsUsdPerYear * votes) / state.total_normalized_vp / stakedUsd) *
      100;
  }
  return aprs;
};

const poolsFunction = async () => {
  const poolsData = await utils.getData(`${OSWAP_STATS_ENDPOINT}/yield`);

  const apyRewards = await getRewardFeed(
    `${LIQUIDITY_PROVIDER_ENDPOINT}/mining-apy`
  );

  const farmingAprs = await getFarmingAprs(
    Object.fromEntries(poolsData.map((p) => [p.address, p.tvlUsd]))
  ).catch((e) => {
    console.error(`oswap-amm: farming rewards unavailable: ${e.message}`);
    return {};
  });

  return poolsData
    .map(({ address, pool, apyBase, ...rest }) => {
      const miningApy = apyRewards[address] || 0;
      const farmingApr = farmingAprs[address] || 0;
      const isFarmed = farmingApr > miningApy;

      return ({
        url: `https://oswap.io/#/swap/${address}`,
        apyReward: isFarmed ? farmingApr : miningApy,
        apyBase,
        rewardTokens: [isFarmed ? OSWAP_TOKEN_ASSET : 'GBYTE'],
        underlyingTokens: getUnderlyingTokensFromSymbol(rest.symbol || ''),
        pool: `${address}-obyte`.toLowerCase(),
        ...rest,
        ...COMMON_DATA,
      })
    })
    .filter(({ apyBase }) => apyBase !== null)
    .filter((p) => p.symbol !== 'O-GBYTE-WBTC-WBTC');
};

module.exports = {
  protocolId: '1778',
  timetravel: false,
  apy: poolsFunction,
};
