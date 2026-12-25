const axios = require('axios');
const bs58 = require('bs58');
const { StakePoolLayout } = require('@solana/spl-stake-pool');
const {
  getPriceApiUrl,
  solanaLstPricePerShare,
} = require('../utils');

const TOROSOL_MINT = 'Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt';
const STAKE_POOL = '3X1zrKG6mkWPrbKNuBckNEwUKeQkEB3FEcbSAUdzzAfp';
const STAKE_POOL_PROGRAM = 'SP12tWFxD9oJsVWNavTTBZvMbA6gkAmxtVgxdqvyvhY';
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

const accountKey = (key) => (typeof key === 'string' ? key : key?.pubkey);

const UPDATE_STAKE_POOL_BALANCE = 7;

const decodeIxData = (data) => {
  if (!data) return null;
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data);
  if (Array.isArray(data) && data.every((n) => Number.isInteger(n))) {
    return Buffer.from(data);
  }
  if (typeof data !== 'string') return null;
  try {
    return Buffer.from(bs58.decode(data));
  } catch (_) {
    try {
      return Buffer.from(data, 'base64');
    } catch (__) {
      return null;
    }
  }
};

const instructionInvokesPoolUpdate = (ix, accountKeys) => {
  const programId = accountKey(ix.programId) || accountKeys[ix.programIdIndex];
  if (programId !== STAKE_POOL_PROGRAM) return false;
  const accounts = ix.accounts || (ix.accountsIndexes || []).map((i) => accountKeys[i]);
  const keys = accounts.map(accountKey);
  // UpdateStakePoolBalance designates the stake pool as instruction account 0.
  if (keys[0] !== STAKE_POOL) return false;
  const raw = decodeIxData(ix.data);
  return Boolean(raw && raw.length >= 1 && raw[0] === UPDATE_STAKE_POOL_BALANCE);
};

const txInvokesPoolUpdate = (tx) => {
  const accountKeys = (tx?.transaction?.message?.accountKeys || []).map(accountKey);
  const instructions = [
    ...(tx?.transaction?.message?.instructions || []),
    ...((tx?.meta?.innerInstructions || []).flatMap((group) => group.instructions || [])),
  ];
  return instructions.some((ix) => instructionInvokesPoolUpdate(ix, accountKeys));
};

const successfulUpdate = async (row) => {
  if (!row || row.err) return null;
  const tx = await rpc('getTransaction', [
    row.signature,
    {
      encoding: 'jsonParsed',
      commitment: 'finalized',
      maxSupportedTransactionVersion: 1,
    },
  ]);
  if (!tx || tx?.meta?.err) return null;
  if (!txInvokesPoolUpdate(tx)) return null;
  const logs = tx?.meta?.logMessages || [];
  if (!logs.some((line) => line.includes('Instruction: UpdateStakePoolBalance'))) {
    return null;
  }
  const blockTime = row.blockTime || tx.blockTime;
  if (!blockTime) {
    throw new Error(`UpdateStakePoolBalance ${row.signature} missing blockTime`);
  }
  return {
    slot: row.slot,
    blockTime,
    signature: row.signature,
  };
};

const decodeAccount = (entry) => {
  if (!entry || !entry.data) return null;
  const raw = Array.isArray(entry.data) ? entry.data[0] : entry.data;
  return Buffer.from(raw, 'base64');
};

const readPoolMintSnapshot = async () => {
  const snap = await rpc('getMultipleAccounts', [
    [STAKE_POOL, TOROSOL_MINT],
    { encoding: 'base64', commitment: 'finalized' },
  ]);
  const poolBuf = decodeAccount(snap?.value?.[0]);
  const mintBuf = decodeAccount(snap?.value?.[1]);
  if (!poolBuf || !mintBuf) {
    throw new Error('toroSOL pool or mint account missing from finalized snapshot');
  }
  const stakePool = StakePoolLayout.decode(poolBuf);
  const mintAmount = mintBuf.readBigUInt64LE(36);
  const totalLamports = BigInt(stakePool.totalLamports.toString());
  const poolTokenSupply = BigInt(stakePool.poolTokenSupply.toString());
  return {
    slot: snap.context?.slot,
    stakePool: {
      totalLamports,
      poolTokenSupply,
      lastEpochTotalLamports: BigInt(stakePool.lastEpochTotalLamports.toString()),
      lastEpochPoolTokenSupply: BigInt(stakePool.lastEpochPoolTokenSupply.toString()),
      lastUpdateEpoch: BigInt(stakePool.lastUpdateEpoch.toString()),
      epochFee: stakePool.epochFee,
      tvlSol: Number(totalLamports) / 1e9,
    },
    mintAmount,
  };
};

// lastEpoch* is snapshotted on the first UpdateStakePoolBalance of lastUpdateEpoch.
// The matching window is that update versus the previous epoch-boundary update,
// not merely the latest two stake-pool signatures.
const stakePoolEpochWindow = async (lastUpdateEpoch, snapshotSlot) => {
  const epochInfo = await rpc('getEpochInfo', [{ commitment: 'finalized' }]);
  const slotsInEpoch = Number(epochInfo.slotsInEpoch);
  const currentEpoch = Number(epochInfo.epoch);
  const epochStart =
    Number(epochInfo.absoluteSlot) -
    Number(epochInfo.slotIndex) -
    (currentEpoch - Number(lastUpdateEpoch)) * slotsInEpoch;
  if (!(slotsInEpoch > 0) || !(epochStart > 0)) {
    throw new Error('toroSOL epoch schedule unavailable; refusing to fabricate APY window');
  }

  let before;
  let currentUpdate = null;
  let previousUpdate = null;
  for (let page = 0; page < 8 && !(currentUpdate && previousUpdate); page++) {
    const opts = { limit: 50, commitment: 'finalized' };
    if (before) opts.before = before;
    const sigs = await rpc('getSignaturesForAddress', [STAKE_POOL, opts]);
    if (!sigs || sigs.length === 0) break;
    for (const row of sigs) {
      before = row.signature;
      const update = await successfulUpdate(row);
      if (!update) continue;
      if (snapshotSlot && update.slot > snapshotSlot) continue;
      if (!currentUpdate) {
        if (update.slot >= epochStart && update.slot < epochStart + slotsInEpoch) {
          currentUpdate = update;
        }
        continue;
      }
      // Previous point is the latest successful update before lastUpdateEpoch.
      // A skipped epoch is allowed: lastEpoch* still snapshots that earlier update.
      if (update.slot < epochStart) {
        previousUpdate = update;
        break;
      }
    }
    if (sigs.length < 50) break;
  }
  if (!currentUpdate || !previousUpdate) {
    throw new Error(
      'toroSOL epoch-aligned UpdateStakePoolBalance points missing; refusing to fabricate APY'
    );
  }
  const epochsBack =
    Math.floor((epochStart - 1 - previousUpdate.slot) / slotsInEpoch) + 1;
  const previousEpoch = Number(lastUpdateEpoch) - epochsBack;
  return {
    currentUpdate,
    previousUpdate,
    epochStart,
    lastUpdateEpoch: Number(lastUpdateEpoch),
    previousEpoch,
    skippedEpochs: Math.max(0, Number(lastUpdateEpoch) - previousEpoch - 1),
  };
};

const apy = async () => {
  const snapshot = await readPoolMintSnapshot();
  const stakePool = snapshot.stakePool;
  const [priceRes, window] = await Promise.all([
    axios.get(getPriceApiUrl(`/prices/current/${solKey}`)),
    stakePoolEpochWindow(stakePool.lastUpdateEpoch, snapshot.slot),
  ]);

  const solPrice = priceRes.data.coins[solKey]?.price;
  if (!solPrice) throw new Error('Unable to fetch SOL price');

  const mintAmount = snapshot.mintAmount;
  const poolTokenSupply = BigInt(stakePool.poolTokenSupply);
  if (mintAmount !== poolTokenSupply) {
    throw new Error(
      `toroSOL mint supply ${mintAmount} does not match poolTokenSupply ${poolTokenSupply} at slot ${snapshot.slot}`
    );
  }

  const rNow = BigInt(stakePool.totalLamports);
  const sNow = poolTokenSupply;
  const rThen = BigInt(stakePool.lastEpochTotalLamports);
  const sThen = BigInt(stakePool.lastEpochPoolTokenSupply);
  if (rNow <= 0n || sNow <= 0n || rThen <= 0n || sThen <= 0n) {
    throw new Error('toroSOL stake pool missing current or last-epoch reserve/supply');
  }

  const tNow = window.currentUpdate.blockTime;
  const tThen = window.previousUpdate.blockTime;
  const days = (tNow - tThen) / 86400;
  if (!(days > 0)) {
    throw new Error('toroSOL epoch-aligned UpdateStakePoolBalance timestamps are not ordered');
  }
  if (window.currentUpdate.slot < window.epochStart || window.previousUpdate.slot >= window.epochStart) {
    throw new Error('toroSOL APY window is not epoch-aligned; refusing same-epoch annualization');
  }

  // User formula: APY = ((R_now/S_now)/(R_then/S_then))^(365/days) - 1
  // R/S already includes epoch reward accrual, supply burns, and backing changes.
  const rsNow = Number(rNow) / Number(sNow);
  const rsThen = Number(rThen) / Number(sThen);
  const apyBase = ((rsNow / rsThen) ** (365 / days) - 1) * 100;
  if (!Number.isFinite(apyBase)) {
    throw new Error('toroSOL APY is not finite');
  }

  const pricePerShare = solanaLstPricePerShare(stakePool);
  const thenUtc = new Date(tThen * 1000).toISOString();
  const nowUtc = new Date(tNow * 1000).toISOString();
  const fee = stakePool.epochFee;
  const feeText =
    fee && Number(fee.denominator) > 0
      ? `epoch fee ${fee.numerator}/${fee.denominator}`
      : 'epoch fee unavailable';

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
      poolMeta: `SPL stake pool R/S ${thenUtc} to ${nowUtc}; lastUpdateEpoch ${window.lastUpdateEpoch}; previousUpdateEpoch ${window.previousEpoch}; skippedEpochs ${window.skippedEpochs}; ${feeText}; ${window.previousUpdate.signature} -> ${window.currentUpdate.signature}`,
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
