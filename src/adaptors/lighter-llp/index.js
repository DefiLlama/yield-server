const utils = require('../utils');

// Lighter's liquidity pool (LLP) on zkLighter, the account projects/lighter-llp reads for TVL
const LLP_INDEX = '281474976710654';
const API = 'https://mainnet.zklighter.elliot.ai/api';
const ACCOUNT_API = `${API}/v1/account?by=index&value=${LLP_INDEX}`;
const PNL_API = `${API}/v2/pnl?by=index&value=${LLP_INDEX}&resolution=1h`;
// Ethereum USDC, the L1 token that deposits into Lighter are bridged from
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const POOL_URL = `https://app.lighter.xyz/public-pools/${LLP_INDEX}`;

const apy = async () => {
  const res = await utils.withRetry(() => utils.getData(ACCOUNT_API));
  const llp = res?.accounts?.[0];
  if (!llp)
    throw new Error(
      `No account ${LLP_INDEX}: ${JSON.stringify(res)?.slice(0, 200)}`
    );
  if (llp.name !== 'Lighter Liquidity Provider (LLP)')
    throw new Error(`Unexpected account ${LLP_INDEX}: ${llp.name}`);

  // latest hourly equity (with spot assets, unlike total_asset_value), the field projects/lighter-llp reads
  const now = Math.floor(Date.now() / 1000);
  const pnl = (
    await utils.withRetry(() =>
      utils.getData(
        `${PNL_API}&start_timestamp=${now - 3 * 3600}&end_timestamp=${now}`
      )
    )
  )?.pnl;
  const equity = parseFloat(pnl?.at(-1)?.total_equity);
  if (!(equity > 0))
    throw new Error(
      `No equity for ${LLP_INDEX}: ${JSON.stringify(pnl)?.slice(0, 200)}`
    );

  return [
    {
      pool: `${LLP_INDEX}-zklighter`,
      chain: utils.formatChain('zklighter'),
      project: 'lighter-llp',
      symbol: 'USDC',
      tvlUsd: equity,
      // the APR the Lighter app shows; parseFloat keeps a missing value NaN, so keepFinite drops the pool
      apyBase: parseFloat(llp.pool_info?.annual_percentage_yield),
      underlyingTokens: [USDC],
      token: null,
      poolMeta: 'LIT stakers only',
      // pool_info.status, not the account's status: 1 is frozen
      frozen: Number(llp.pool_info?.status) === 1,
      url: POOL_URL,
    },
  ].filter(utils.keepFinite);
};

module.exports = {
  protocolId: '9181',
  timetravel: false,
  apy,
  url: POOL_URL,
};
