const candleBuckets = 16;
const smoothingBuckets = 11;
const ticksPerPriceUnit = 1.0001;

function units(raw, decimals) {
  if (!Number.isInteger(decimals) || decimals < 0) return NaN;
  const scale = 10n ** BigInt(decimals);
  const amount = BigInt(raw);
  return Number(amount / scale) + Number(amount % scale) / Number(scale);
}

function liquidityAtTick(candle, [decimals0, decimals1], fee) {
  const sqrtPrice = Math.pow(ticksPerPriceUnit, candle.close / 2);
  const liquidity = Number(candle.liquidity);
  const amount0 = liquidity / (sqrtPrice * Math.pow(10, decimals0));
  const amount1 = (liquidity * sqrtPrice) / Math.pow(10, decimals1);
  const token1PerToken0 =
    Math.pow(ticksPerPriceUnit, candle.close) *
    Math.pow(10, decimals0 - decimals1);
  return (amount1 + amount0 * token1PerToken0) * fee;
}

// Matches /markets: token1 is the reference token and each bucket uses its own active liquidity.
function latestIv(candles, decimals, feeTier) {
  if (candles.length === 0 || !(feeTier > 0) || feeTier >= 0x800000)
    return undefined;
  const ordered = [...candles].sort(
    (a, b) => Number(a.bucketStart) - Number(b.bucketStart)
  );
  const fee = feeTier / 1e6;
  const fallback = liquidityAtTick(ordered.at(-1), decimals, fee);
  const ratios = ordered.map((candle) => {
    const atTick = liquidityAtTick(candle, decimals, fee);
    const liquidity = Number.isFinite(atTick) && atTick > 0 ? atTick : fallback;
    return liquidity > 0
      ? units(candle.volumeToken1, decimals[1]) / liquidity
      : NaN;
  });
  const latest = ratios.findLastIndex(Number.isFinite);
  if (latest < 0) return undefined;
  const window = ratios
    .slice(Math.max(0, latest + 1 - smoothingBuckets), latest + 1)
    .filter(Number.isFinite);
  const mean = window.reduce((sum, ratio) => sum + ratio, 0) / window.length;
  return 2 * fee * Math.sqrt(mean * 365);
}

function normalCdf(x) {
  if (!Number.isFinite(x)) return x > 0 ? 1 : 0;
  const z = x / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * Math.abs(z));
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) *
      t +
      0.254829592) *
      t *
      Math.exp(-z * z);
  return 0.5 * (1 + (z >= 0 ? y : -y));
}

// One day at normalized spot 1, as in /markets coveredCallApr24h and SDK rvFairApr.
function expectedApr(sigma, widthTicks) {
  if (!Number.isFinite(sigma) || !(sigma > 0) || !(widthTicks > 0))
    return undefined;
  const high = Math.exp((widthTicks / 2) * Math.log(ticksPerPriceUnit));
  const low = 1 / high;
  const liquidity = 1 / (1 / Math.sqrt(low) - 1 / Math.sqrt(high));
  const lnLow = Math.log(low);
  const lnHigh = Math.log(high);
  const daysInYears = 1 / 365;
  const steps = 96;
  let weighted = 0;
  for (let i = 0; i < steps; i++) {
    const t = ((i + 0.5) / steps) * daysInYears;
    const s = sigma * Math.sqrt(t);
    const m = -(s * s) / 2;
    const shift = m + (s * s) / 2;
    const mass =
      normalCdf((lnHigh - shift) / s) - normalCdf((lnLow - shift) / s);
    weighted += Math.exp(m / 2 + (s * s) / 8) * mass;
  }
  const fees =
    ((sigma * sigma * liquidity) / 4) * (weighted / steps) * daysInYears;
  const apr = (fees / daysInYears) * 100;
  return Number.isFinite(apr) ? apr : undefined;
}

module.exports = { candleBuckets, expectedApr, latestIv, units };
