const utils = require('../utils');

// Allow five minutes for the one-minute CDN window, transport and clock skew.
const MAX_SNAPSHOT_AGE_MS = 5 * 60 * 1000;

// Retry once without mixing rows from separate reads.
async function readMarkets() {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 3000));
    let snapshot;
    try {
      snapshot = await utils.getData('https://surflending.org/api/getAllPoolInfos');
    } catch (error) {
      if (attempt) throw error;
      continue;
    }
    const { poolInfos, complete, unavailablePools, stalePools, generatedAt } = snapshot || {};
    const age = Date.now() - generatedAt;
    if (
      Number.isSafeInteger(generatedAt) && age >= -60000 && age <= MAX_SNAPSHOT_AGE_MS &&
      complete === true &&
      Array.isArray(unavailablePools) && !unavailablePools.length &&
      Array.isArray(stalePools) && !stalePools.length &&
      poolInfos && Object.keys(poolInfos).length
    ) return poolInfos;
  }
  throw new Error('Surf Lending: incomplete or expired market data');
}

const axios = require('axios');
const markets = require('./markets.json');

// Skip a pool that fails a check rather than stopping every market.
function readBalances(rows) {
  return markets.flatMap((market) => {
    try {
      return [readBalance(rows, market)];
    } catch (error) {
      console.error(error.message);
      return [];
    }
  });
}

function readBalance(rows, { poolId, address, nft, unit }) {
  const matches = rows.filter(row => row.address === address &&
    row.asset_list?.some(a => a.policy_id + a.asset_name === nft && a.quantity === '1'));
  if (matches.length !== 1) throw new Error('Surf Lending: missing or duplicate pool ' + poolId);
  const row = matches[0];
  const datum = row.inline_datum.value;
  const [ref, supply, debt, reserve, shares] = datum.fields;
  const [hash, index] = ref.fields;
  if (datum.constructor !== 0 || datum.fields.length !== 5 || ref.constructor !== 0 ||
      ref.fields.length !== 2 || hash.bytes + ':' + index.int !== poolId ||
      ![supply, debt, reserve, shares].every(x => Number.isSafeInteger(x.int) && x.int >= 0) ||
      debt.int > supply.int)
    throw new Error('Surf Lending: invalid pool datum ' + poolId);

  // ADA pools carry an extra 2 ADA in the script output.
  const held = unit === 'lovelace' ? BigInt(row.value) - 2000000n :
    BigInt(row.asset_list.find(a => a.policy_id + a.asset_name === unit)?.quantity ?? '0');
  if (held !== BigInt(supply.int) - BigInt(debt.int) + BigInt(reserve.int))
    throw new Error('Surf Lending: inconsistent pool balance ' + poolId);
  return { poolId, unit, supplied: supply.int, borrowed: debt.int };
}

const apy = async () => {
  const [poolInfos, { poolIds }, { coins }, { data }] = await Promise.all([
    readMarkets(),
    utils.getData('https://surflending.org/api/getPoolIds'),
    utils.getPriceApiData('/prices/current/coingecko:cardano'),
    axios.post('https://api.koios.rest/api/v1/address_utxos', {
      _addresses: markets.map(m => m.address),
      _extended: true,
    }, { timeout: 30000 }),
  ]);
  const adaUsd = coins['coingecko:cardano']?.price;
  if (!Number.isFinite(adaUsd) || adaUsd <= 0)
    throw new Error('Surf Lending: missing ADA price');
  if (!Array.isArray(poolIds) || new Set(poolIds).size !== poolIds.length ||
      poolIds.length !== Object.keys(poolInfos).length ||
      poolIds.some(id => !/^[0-9a-f]{64}:[0-9]+$/.test(id) || !poolInfos[id]))
    throw new Error('Surf Lending: market list mismatch');

  // New markets are skipped until they are added to markets.json.
  const listed = new Set(markets.map((m) => m.poolId));
  const unlisted = poolIds.filter((id) => !listed.has(id));
  if (unlisted.length)
    console.error('Surf Lending: refresh markets.json, skipping ' + unlisted.join(', '));

  // Use the published rate model (including staking adjustments) only
  // when its balances agree with the pool NFTs on Cardano.
  const balances = readBalances(data).filter(({ poolId, unit, supplied, borrowed }) => {
    const p = poolInfos[poolId];
    if (p && (p.asset.policyId + p.asset.assetName || 'lovelace') === unit &&
        p.totalSupplied === supplied && p.totalBorrowed === borrowed)
      return true;
    console.error('Surf Lending: snapshot differs from chain ' + poolId);
    return false;
  });
  const receipts = new Set();
  const validAsset = ({ policyId, assetName }) =>
    typeof policyId === 'string' && /^[0-9a-f]{56}$/.test(policyId) &&
    typeof assetName === 'string' && /^(?:[0-9a-f]{2}){0,32}$/.test(assetName);
  // A zero-supply pool has no lender rate. Separate isolated markets by their
  // receipt token, even when several markets lend the same asset.
  return balances
    .filter(({ supplied }) => supplied > 0)
    .map(({ poolId, supplied: totalSupplied, borrowed: totalBorrowed }) => {
      const p = poolInfos[poolId];
      const {
        asset,
        cToken,
        price,
        supplyApy,
        borrowApr,
      } = p;
      if (
        !(validAsset(asset) || (asset.policyId === '' && asset.assetName === '' &&
          asset.decimals === 6 && asset.ticker === 'ADA' && price === 1)) ||
        !validAsset(cToken) ||
        receipts.has(cToken.policyId + cToken.assetName) ||
        !asset.ticker?.trim() ||
        !Array.isArray(p.collateralAssets) || p.collateralAssets.length !== 1 ||
        !p.collateralAssets[0].asset.ticker?.trim() ||
        p.collateralAssets[0].maxBorrowLTV !== p.maxBorrowLTV ||
        !Number.isFinite(p.maxBorrowLTV) || p.maxBorrowLTV < 0 || p.maxBorrowLTV > 1 ||
        !Number.isSafeInteger(totalSupplied) ||
        !Number.isSafeInteger(totalBorrowed) ||
        totalSupplied < totalBorrowed ||
        totalBorrowed < 0 ||
        !Number.isInteger(asset.decimals) ||
        asset.decimals < 0 || asset.decimals > 18 ||
        !Number.isFinite(price) ||
        price <= 0 ||
        !Number.isFinite(supplyApy) ||
        !Number.isFinite(borrowApr) || borrowApr < 0
      )
        throw new Error('Surf Lending: invalid market data');

      // SURF quotes ADA per whole token and reports balances in base units.
      const usdPerUnit = (price * adaUsd) / 10 ** asset.decimals;
      const unit = asset.policyId + asset.assetName || 'lovelace';
      const token = cToken.policyId + cToken.assetName;
      receipts.add(token);
      return {
        pool: token + '-cardano',
        token,
        chain: 'Cardano',
        project: 'surf-lending',
        symbol: asset.ticker,
        poolMeta:
          p.collateralAssets.map((c) => c.asset.ticker).join('/') +
          ' collateral',
        underlyingTokens: [unit],
        borrowToken: unit,
        tvlUsd: (totalSupplied - totalBorrowed) * usdPerUnit,
        totalSupplyUsd: totalSupplied * usdPerUnit,
        totalBorrowUsd: totalBorrowed * usdPerUnit,
        apyBase: supplyApy * 100,
        // Debt accrues simple interest on the original principal.
        apyBaseBorrow: borrowApr * 100,
        ltv: p.maxBorrowLTV,
      };
    });
};

module.exports = {
  protocolId: '6494',
  timetravel: false,
  apy,
  url: 'https://surflending.org/',
};
