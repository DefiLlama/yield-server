const axios = require('axios');
const sdk = require('@defillama/sdk');
const utils = require('../utils');

const SOFR_URL =
  'https://markets.newyorkfed.org/api/rates/secured/sofr/last/1.json';
const YLDS_PRICE_KEY = 'provenance:uylds.fcc';

// YLDS pays the overnight SOFR rate less 35 basis points, with a minimum of 0. It accrues as
// simple interest and is paid and reinvested once a month.
// https://cdn.figure.com/docs/markets/fcc-prospectus.pdf
const SPREAD = 0.35;
const PAYOUTS_PER_YEAR = 12;

// YLDS on Provenance has no pool: Figure's own stock there cannot be told from holders' tokens.
const YLDS = {
  stellar: 'YLDS-GAC7MOPTQLQUM3KC24AW4GHS3RLF72LPEZO54AH7EZ6TSMGRB5SOAVH3',
  tempo: '0x20c0000000000000000000003337951a5a9d94b2',
};

const supplies = {
  stellar: async () => {
    const [code, issuer] = YLDS.stellar.split('-');
    const { data } = await axios.get(
      `https://horizon.stellar.org/assets?asset_code=${code}&asset_issuer=${issuer}`
    );
    const [asset] = data._embedded.records;
    return (
      Number(asset.balances.authorized) +
      Number(asset.liquidity_pools_amount) +
      Number(asset.contracts_amount)
    );
  },
  tempo: async () => {
    const { output } = await sdk.api.erc20.totalSupply({
      chain: 'tempo',
      target: YLDS.tempo,
    });
    return output / 1e6;
  },
};

const apy = async () => {
  const [{ data: sofr }, prices, ...amounts] = await Promise.all([
    axios.get(SOFR_URL),
    utils.getPriceApiCoins([YLDS_PRICE_KEY]),
    ...Object.keys(YLDS).map((chain) => supplies[chain]()),
  ]);
  const apr = Math.max(sofr.refRates[0].percentRate - SPREAD, 0);
  const apyBase = utils.aprToApy(apr, PAYOUTS_PER_YEAR);

  return Object.entries(YLDS)
    .map(([chain, token], i) => ({
      pool: `${token}-${chain}`,
      chain: utils.formatChain(chain),
      project: 'figure-tokenized-securities',
      symbol: 'YLDS',
      token,
      tvlUsd: amounts[i] * prices[YLDS_PRICE_KEY]?.price,
      apyBase,
      underlyingTokens: [token],
    }))
    .filter(utils.keepFinite);
};

module.exports = {
  protocolId: '9661',
  timetravel: false,
  apy,
  url: 'https://www.ylds.com',
};
