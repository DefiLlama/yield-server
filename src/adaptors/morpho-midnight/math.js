// Pure helpers for the morpho-midnight adaptor: no I/O.
// A Midnight credit unit pays 1 loan token at maturity, so a Take price below 1 is a fixed rate to maturity.

const YEAR = 365 * 86400;
const MIN_TTM = 86400; // a one-tick price step hours before maturity annualises to nonsense

// Take event of the deployed Midnight contract (18 fields; differs from the public repo's 13-field event)
const TAKE_EVENT =
  'event Take(address caller, bytes32 offerHash, bytes32 indexed id_, bool offerIsBuy, address indexed maker, bytes32 group, address ratifier, bytes ratifierData, uint256 units, address indexed taker, uint256 buyerAssets, uint256 sellerAssets, uint256 consumed, uint256 buyerPendingFeeIncrease, uint256 sellerPendingFeeDecrease, int256 totalUnitsDelta, address receiver, address payer)';

// Price at or above par is not a lending rate (e.g. MidnightWithdrawableCallback recycles repaid assets at par).
const isRateTake = ({ units, buyerAssets }) =>
  buyerAssets > 0n && buyerAssets < units;

// Lender and borrower APY (fractions) of one Take held to maturity; null if it carries no rate.
const takeApys = (take, maturity) => {
  const ttm = maturity - take.timestamp;
  if (!isRateTake(take) || ttm < MIN_TTM) return null;
  const payoff = take.units - take.buyerPendingFeeIncrease;
  if (payoff <= 0n) return null;
  const annualise = (ratio) => Math.pow(ratio, YEAR / ttm) - 1;
  return {
    apy: annualise(Number(payoff) / Number(take.buyerAssets)),
    apyBorrow:
      take.sellerAssets > 0n
        ? annualise(Number(take.units) / Number(take.sellerAssets))
        : null,
  };
};

// getEventLogs gives block numbers only: place a block in time between two blocks of known time.
const interpolateTimestamp = (block, from, to) =>
  Math.round(
    from.timestamp +
      ((block - from.block) * (to.timestamp - from.timestamp)) /
        (to.block - from.block)
  );

// Units-weighted lender and borrower APY (percent) of one market's Takes; null if none carries a rate.
const marketRates = (takes, maturity, minUnits) => {
  let w = 0;
  let wApy = 0;
  let wBorrow = 0;
  let wApyBorrow = 0;
  for (const take of takes) {
    if (take.units < minUnits) continue;
    const r = takeApys(take, maturity);
    if (!r) continue;
    const units = Number(take.units);
    w += units;
    wApy += r.apy * units;
    if (r.apyBorrow !== null) {
      wBorrow += units;
      wApyBorrow += r.apyBorrow * units;
    }
  }
  if (!w) return null;
  return {
    apyBase: (wApy / w) * 100,
    apyBaseBorrow: wBorrow ? (wApyBorrow / wBorrow) * 100 : null,
  };
};

module.exports = {
  TAKE_EVENT,
  isRateTake,
  takeApys,
  interpolateTimestamp,
  marketRates,
};
