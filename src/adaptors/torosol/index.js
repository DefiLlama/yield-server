const axios = require('axios');
const {
  getStakePoolInfo,
  getPriceApiUrl,
  solanaLstPricePerShare,
} = require('../utils');

const TOROSOL_MINT = 'Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt';
const STAKE_POOL = '3X1zrKG6mkWPrbKNuBckNEwUKeQkEB3FEcbSAUdzzAfp';
const SOL = 'So11111111111111111111111111111111111111112';
const solKey = `solana:${SOL}`;

const rpcUrls = () =>
  [
    process.env.SOLANA_RPC,
    'https://api.mainnet-beta.solana.com',
    'https://solana-rpc.publicnode.com',
  ].filter(Boolean);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const rpc = async (method, params) => {
  let lastErr;
  for (const url of rpcUrls()) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await axios.post(
          url,
          { jsonrpc: '2.0', id: 1, method, params },
          { timeout: 20000, headers: { 'Content-Type': 'application/json' } }
        );
        if (res.data.error) throw new Error(`${method}: ${res.data.error.message}`);
        return res.data.result;
      } catch (err) {
        lastErr = err;
        await sleep(350 * attempt);
      }
    }
  }
  throw lastErr;
};

const stakePoolUpdateTimes = async () => {
  const sigs = await rpc('getSignaturesForAddress', [
    STAKE_POOL,
    { limit: 50, commitment: 'finalized' },
  ]);
  const updates = [];
  for (const row of sigs || []) {
    const tx = await rpc('getTransaction', [
      row.signature,
      {
        encoding: 'jsonParsed',
        commitment: 'finalized',
        maxSupportedTransactionVersion: 1,
      },
    ]);
    const logs = tx?.meta?.logMessages || [];
    if (logs.some((line) => line.includes('Instruction: UpdateStakePoolBalance'))) {
      if (!row.blockTime) {
        throw new Error(`UpdateStakePoolBalance ${row.signature} missing blockTime`);
      }
      updates.push({
        slot: row.slot,
        blockTime: row.blockTime,
        signature: row.signature,
      });
      if (updates.length === 2) break;
    }
  }
  if (updates.length < 2) {
    throw new Error(
      'toroSOL historical UpdateStakePoolBalance points missing; refusing to fabricate APY'
    );
  }
  return updates;
};

const apy = async () => {
  const [stakePool, priceRes, mintSupply, updates] = await Promise.all([
    getStakePoolInfo(STAKE_POOL),
    axios.get(getPriceApiUrl(`/prices/current/${solKey}`)),
    rpc('getTokenSupply', [TOROSOL_MINT, { commitment: 'finalized' }]),
    stakePoolUpdateTimes(),
  ]);

  const solPrice = priceRes.data.coins[solKey]?.price;
  if (!solPrice) throw new Error('Unable to fetch SOL price');

  const mintAmount = Number(mintSupply?.value?.amount);
  if (!Number.isFinite(mintAmount) || mintAmount !== stakePool.poolTokenSupply) {
    throw new Error(
      `toroSOL mint supply ${mintAmount} does not match poolTokenSupply ${stakePool.poolTokenSupply}`
    );
  }

  const rNow = stakePool.totalLamports;
  const sNow = stakePool.poolTokenSupply;
  const rThen = stakePool.lastEpochTotalLamports;
  const sThen = stakePool.lastEpochPoolTokenSupply;
  if (!rNow || !sNow || !rThen || !sThen) {
    throw new Error('toroSOL stake pool missing current or last-epoch reserve/supply');
  }

  const tNow = updates[0].blockTime;
  const tThen = updates[1].blockTime;
  const days = (tNow - tThen) / 86400;
  if (!(days > 0)) {
    throw new Error('toroSOL UpdateStakePoolBalance timestamps are not ordered');
  }

  // User formula: APY = ((R_now/S_now)/(R_then/S_then))^(365/days) - 1
  // R/S already includes epoch reward accrual, supply burns, and backing changes.
  const apyBase = (((rNow / sNow) / (rThen / sThen)) ** (365 / days) - 1) * 100;
  if (!Number.isFinite(apyBase)) {
    throw new Error('toroSOL APY is not finite');
  }

  const pricePerShare = solanaLstPricePerShare(stakePool);
  const thenUtc = new Date(tThen * 1000).toISOString();
  const nowUtc = new Date(tNow * 1000).toISOString();

  return [
    {
      pool: TOROSOL_MINT,
      chain: 'Solana',
      project: 'torosol',
      symbol: 'toroSOL',
      tvlUsd: stakePool.tvlSol * solPrice,
      apyBase,
      ...(pricePerShare > 0 && { pricePerShare }),
      underlyingTokens: [SOL],
      token: TOROSOL_MINT,
      poolMeta: `SPL stake pool R/S ${thenUtc} to ${nowUtc}; epoch fee 0`,
      isIntrinsicSource: true,
    },
  ];
};

module.exports = {
  protocolId: '9733',
  timetravel: false,
  apy,
  url: 'https://torosol.fun',
};
