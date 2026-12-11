const sdk = require('@defillama/sdk');
const utils = require('../utils');

const ton = sdk.chains.ton;

// Tonstakers liquid staking pool and its tsTON jetton (the minter address at get_pool_full_data value 12)
const POOL = 'EQCkWxfyhAkim3g2DjKQQg8T5P4g-Q1-K_jErGcDJZ4i-vqR';
const TSTON = 'EQC98_qAmNEptUtPc7W6xdHh_ZHrBUFpw5Ft_IzNU20QAJav';
const NATIVE_TON = 'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c';

// The pool pays out once per validation round (65536 s, TON config param 15), so a window of 28 whole rounds (about 21.2 days) always holds 28 payouts
const WINDOW = 28 * 65536;
const YEAR = 365 * 24 * 60 * 60;

// get_pool_full_data of this contract version returns 30 values: total_balance at 2 and supply (tsTON the pool accounts for) at 13
const STACK_LENGTH = 30;

// The pool's state at a masterchain block (or now, without one)
const poolState = async (seqno) => {
  const res = await ton.toncenterPost({
    path: 'runGetMethod',
    body: { address: POOL, method: 'get_pool_full_data', stack: [], seqno },
  });
  if (!res?.ok || res.result?.exit_code !== 0)
    throw new Error(`get_pool_full_data: ${JSON.stringify(res)}`);
  const { stack } = res.result;
  if (stack.length !== STACK_LENGTH)
    throw new Error(
      `Expected ${STACK_LENGTH} values from get_pool_full_data, got ${stack.length}`
    );
  if (stack[2][0] !== 'num' || stack[13][0] !== 'num')
    throw new Error('Unexpected get_pool_full_data layout');
  const totalBalance = Number(BigInt(stack[2][1]));
  const supply = Number(BigInt(stack[13][1]));
  if (!(totalBalance > 0) || !(supply > 0))
    throw new Error(`Invalid pool state: ${totalBalance}/${supply}`);
  return { totalBalance, rate: totalBalance / supply };
};

const apy = async () => {
  const { number: pastSeqno } = await ton.getBlockAtTimestamp({
    timestamp: Math.floor(Date.now() / 1000) - WINDOW,
  });
  const past = await poolState(pastSeqno);
  const current = await poolState();

  // tsTON's exchange rate (TON per tsTON) over the window, annualised
  const apyBase = (Math.pow(current.rate / past.rate, YEAR / WINDOW) - 1) * 100;
  if (!Number.isFinite(apyBase)) throw new Error(`Invalid APY: ${apyBase}`);

  const prices = await utils.getPriceApiCoins(['coingecko:the-open-network']);
  const tonPrice = prices['coingecko:the-open-network']?.price;
  if (!tonPrice) throw new Error('No TON price');

  return [
    {
      pool: `${TSTON}-ton`.toLowerCase(),
      chain: utils.formatChain('ton'),
      project: 'tonstakers-lsd',
      symbol: utils.formatSymbol('tsTON'),
      tvlUsd: (current.totalBalance / 1e9) * tonPrice,
      apyBase,
      pricePerShare: current.rate,
      underlyingTokens: [NATIVE_TON],
      token: TSTON,
      isIntrinsicSource: true,
    },
  ];
};

module.exports = {
  protocolId: '3542',
  timetravel: false,
  apy,
  url: 'https://app.tonstakers.com',
};
