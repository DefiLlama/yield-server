const utils = require('../utils');
const { Address } = require('@ton/core');

const MIN_TVL_USD = 10000;
const MAX_PRICE_DIVERGENCE = 2;
const API_URL = 'https://mainnet.api.dedust.io/v4/api/get_pools';
const PAGE_SIZE = 100;
const MAX_PAGES = 50;
const NATIVE_TON = 'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c';

const formatAddress = (addr) => {
    if (addr === 'native') {
        return NATIVE_TON;
    }
    const raw = addr.startsWith('jetton:') ? addr.slice(7) : addr;
    try {
        return Address.parse(raw).toString();
    } catch {
        return raw;
    }
}

const priceKey = (addr) => `ton:${formatAddress(addr)}`;

const amountOf = (reserve, decimals) => {
    const units = Number.isInteger(reserve) && reserve >= 0
        ? reserve
        : typeof reserve === 'string' && /^[0-9]+$/.test(reserve)
            ? Number(reserve)
            : undefined;
    const scale = 10 ** decimals;
    if (units === undefined || !Number.isFinite(units) || !Number.isFinite(scale)) return undefined;
    const amount = units / scale;
    return Number.isFinite(amount) ? amount : undefined;
}

// both sides priced: keep the venue tvl unless it is over 2x the coins figure
// one side priced: 2x it on cpmm (both reserves > 0), capped parity on stable,
// the priced side alone otherwise, never above venue; skip pools we cannot value
const tvlUsd = (p, left, right, prices) => {
    const venue = Number(p.tvl_usd);
    if (!Array.isArray(p.reserves) || p.reserves.length < 2) return 0;
    const keyA = priceKey(p.assets[0]);
    const keyB = priceKey(p.assets[1]);
    const quoteA = prices[keyA] || {};
    const quoteB = prices[keyB] || {};
    const priceA = Number.isFinite(quoteA.price) && quoteA.price > 0 ? quoteA.price : undefined;
    const priceB = Number.isFinite(quoteB.price) && quoteB.price > 0 ? quoteB.price : undefined;
    if (priceA === undefined && priceB === undefined) return 0;
    const pricedAmount = (key, reserve, decimals) => {
        if (!Number.isInteger(decimals) || decimals < 0) return undefined;
        if (key === `ton:${NATIVE_TON}` && decimals !== 9) return undefined;
        return amountOf(reserve, decimals);
    };
    if (priceA !== undefined && priceB !== undefined) {
        const amountA = pricedAmount(keyA, p.reserves[0], quoteA.decimals);
        const amountB = pricedAmount(keyB, p.reserves[1], quoteB.decimals);
        if (amountA === undefined || amountB === undefined) return 0;
        const tvl = amountA * priceA + amountB * priceB;
        if (!Number.isFinite(tvl)) return 0;
        return venue > MAX_PRICE_DIVERGENCE * tvl ? tvl : venue;
    }
    const aPriced = priceA !== undefined;
    const pricedAmt = pricedAmount(aPriced ? keyA : keyB, aPriced ? p.reserves[0] : p.reserves[1], (aPriced ? quoteA : quoteB).decimals);
    const unpricedReserve = aPriced ? p.reserves[1] : p.reserves[0];
    const unpricedUnits = amountOf(unpricedReserve, 0);
    if (pricedAmt === undefined || unpricedUnits === undefined) return 0;
    const pricedPrice = aPriced ? priceA : priceB;
    const priced = pricedAmt * pricedPrice;
    let tvl = priced;
    if (p.type === 'cpmm_v1' || p.type === 'cpmm_v2') {
        tvl = pricedAmt > 0 && unpricedUnits > 0 ? 2 * priced : priced;
    } else if (p.type === 'stable') {
        const decimals = (aPriced ? right : left).decimals;
        if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return 0;
        const unpricedAmt = amountOf(unpricedReserve, decimals);
        if (unpricedAmt === undefined) return 0;
        tvl = priced + Math.min(unpricedAmt * pricedPrice, priced);
    }
    return Number.isFinite(tvl) ? Math.min(venue, tvl) : 0;
}

const fetchPoolRows = async () => {
    const allRows = [];
    const assetsMetadata = {};
    let offset = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
        const res = await utils.getData(API_URL, {
            limit: PAGE_SIZE,
            offset,
            sort_by: 'tvl',
            sort_direction: 'desc',
        });
        const rows = res.pool_rows || [];
        Object.assign(assetsMetadata, res.assets_metadata || {});
        allRows.push(...rows);
        const minRowTvl = rows.length
            ? Number(rows[rows.length - 1].tvl_usd)
            : 0;
        if (rows.length < PAGE_SIZE || minRowTvl < MIN_TVL_USD) break;
        offset += PAGE_SIZE;
        if (page === MAX_PAGES - 1) {
            console.warn(`dedust: hit MAX_PAGES (${MAX_PAGES}); stopping pagination at offset ${offset}`);
        }
    }
    return { rows: allRows, assetsMetadata };
}

const getApy = async () => {
    const { rows, assetsMetadata } = await fetchPoolRows();

    const assetInfo = {};
    for (const [key, meta] of Object.entries(assetsMetadata)) {
        assetInfo[key] = {
            decimals: meta.decimals,
            price: Number(meta.usd_price || 0),
            symbol: meta.ticker || meta.name || key,
        };
    }

    const eligible = new Set();
    const priceKeySet = new Set();
    for (const row of rows) {
        for (const p of row.pools || []) {
            if (typeof p.dex !== 'string' || !p.dex.startsWith('dedust')) continue;
            if (!(Number(p.tvl_usd) >= MIN_TVL_USD)) continue;
            if (!Array.isArray(p.assets) || p.assets.length < 2) continue;
            if (typeof p.assets[0] !== 'string' || typeof p.assets[1] !== 'string') continue;
            eligible.add(p);
            priceKeySet.add(priceKey(p.assets[0]));
            priceKeySet.add(priceKey(p.assets[1]));
        }
    }

    const priceKeys = [...priceKeySet];
    const prices = priceKeys.length ? await utils.getPriceApiCoins(priceKeys, { strict: true }) : {};
    // a failed request throws inside the helper; an empty map means no keys were priced
    if (priceKeys.length && !Object.keys(prices).length) {
        throw new Error('dedust: no coins prices');
    }

    const pools = [];
    for (const row of rows) {
        for (const p of row.pools || []) {
            if (!eligible.has(p)) continue;
            const leftAddr = p.assets[0];
            const rightAddr = p.assets[1];
            const left = assetInfo[leftAddr];
            const right = assetInfo[rightAddr];
            if (!left || !right) continue;
            const tvl = tvlUsd(p, left, right, prices);
            if (!(tvl >= MIN_TVL_USD)) continue;

            const leftSym = left.symbol === 'TON' ? 'GRAM' : left.symbol;
            const rightSym = right.symbol === 'TON' ? 'GRAM' : right.symbol;
            let symbol;
            if (leftSym == 'USDT') {
                symbol = `${rightSym}-${leftSym}`;
            } else if (rightSym == 'USDT') {
                symbol = `${leftSym}-${rightSym}`;
            } else if (leftSym == 'GRAM') {
                symbol = `${rightSym}-${leftSym}`;
            } else {
                symbol = `${leftSym}-${rightSym}`;
            }

            // DeDust's apr_fees is a 24h fee APR; publish it as-is instead of
            // compounding a one-day spike into an impossible APY.
            const apyBase = Number(p.apr_fees) || 0;
            const apyReward = Number(p.apr_rewards) || 0;
            const rewardAssets = Array.isArray(p.reward_assets)
                ? p.reward_assets.filter((a) => typeof a === 'string').map(formatAddress)
                : [];

            pools.push({
                pool: `${p.address}-ton`.toLowerCase(),
                chain: 'Ton',
                project: 'dedust',
                symbol,
                tvlUsd: tvl,
                apyBase,
                apyReward: apyReward || undefined,
                rewardTokens: rewardAssets.length ? rewardAssets : undefined,
                underlyingTokens: [formatAddress(leftAddr), formatAddress(rightAddr)],
                url: `https://dedust.io/pools/${p.address}`,
            });
        }
    }
    return pools;
};

module.exports = {
  protocolId: '2617',
    timetravel: false,
    apy: getApy,
    url: 'https://dedust.io/',
};
