// Pure helpers for the morpho-midnight adaptor: no I/O.
// A Midnight credit unit pays 1 loan token at maturity, so a Take price below 1 is a fixed rate to maturity.

const YEAR = 365 * 86400;
const MIN_TTM = 86400; // a one-tick price step hours before maturity annualises to nonsense
const LOSS_FACTOR_MAX = 2n ** 128n - 1n; // market fully lost to bad debt
const MIN_TAKE_USD = 1000; // smaller Takes are too noisy to set a market's rate

// Take event of the deployed Midnight contract (18 fields; differs from the public repo's 13-field event)
const TAKE_EVENT =
  'event Take(address caller, bytes32 offerHash, bytes32 indexed id_, bool offerIsBuy, address indexed maker, bytes32 group, address ratifier, bytes ratifierData, uint256 units, address indexed taker, uint256 buyerAssets, uint256 sellerAssets, uint256 consumed, uint256 buyerPendingFeeIncrease, uint256 sellerPendingFeeDecrease, int256 totalUnitsDelta, address receiver, address payer)';

// Price at or above par is not a lending rate (e.g. MidnightWithdrawableCallback recycles repaid assets at par).
const isRateTake = ({ units, buyerAssets }) =>
  buyerAssets > 0n && buyerAssets < units;

// Lender and borrower APY (fractions) of one Take held to maturity; null if it carries no rate.
// Only a Take that minted credit units (totalUnitsDelta > 0) has a borrower: 0 is one lender selling to another,
// < 0 a borrower buying credit back.
// A deep discount close to maturity can annualise past Number.MAX_VALUE; such a rate is dropped.
const takeApys = (take, maturity) => {
  const ttm = maturity - take.timestamp;
  if (!isRateTake(take) || ttm < MIN_TTM) return null;
  const payoff = take.units - take.buyerPendingFeeIncrease;
  if (payoff <= 0n) return null;
  const annualise = (ratio) => Math.pow(ratio, YEAR / ttm) - 1;
  const apy = annualise(Number(payoff) / Number(take.buyerAssets));
  if (!Number.isFinite(apy)) return null;
  const apyBorrow =
    take.totalUnitsDelta > 0n && take.sellerAssets > 0n
      ? annualise(Number(take.units) / Number(take.sellerAssets))
      : null;
  return { apy, apyBorrow: Number.isFinite(apyBorrow) ? apyBorrow : null };
};

// Fallback when an RPC returns logs without blockTimestamp: place a block in time between two blocks of known time.
const interpolateTimestamp = (block, from, to) =>
  Math.round(
    from.timestamp +
      ((block - from.block) * (to.timestamp - from.timestamp)) /
        (to.block - from.block)
  );

// Time of a Take log: the RPC's blockTimestamp when present, else interpolated (block times change over time).
const logTimestamp = ({ blockNumber, blockTimestamp }, from, to) => {
  const t = Number(blockTimestamp);
  return t > 0 ? t : interpolateTimestamp(Number(blockNumber), from, to);
};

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

// Smallest Take (in loan token units) that counts for the rate; null when the token cannot be priced.
const minTakeUnits = (token) =>
  token?.price > 0 && Number.isInteger(token.decimals)
    ? BigInt(Math.ceil((MIN_TAKE_USD / token.price) * 10 ** token.decimals))
    : null;

// One fixed-rate lending pool per live market; null when it should not be listed.
// tvlUsd is the lenders' credit (totalUnits): Midnight has no idle pool, and supply - borrow would
// be ~0 on most markets and jump on every early repayment.
const buildPool = ({
  chain,
  id,
  loanToken,
  maturity,
  collateralTokens,
  totalUnits,
  withdrawable,
  lossFactor,
  rates,
  tokens,
  now,
}) => {
  const loan = tokens[loanToken.toLowerCase()];
  if (
    maturity <= now ||
    lossFactor === LOSS_FACTOR_MAX ||
    totalUnits === 0n ||
    !rates ||
    !loan ||
    !Number.isFinite(loan.price) ||
    !Number.isInteger(loan.decimals)
  )
    return null;
  const toUsd = (units) => (Number(units) / 10 ** loan.decimals) * loan.price;
  const owed = totalUnits > withdrawable ? totalUnits - withdrawable : 0n;
  const maturityIso = new Date(maturity * 1000).toISOString();
  const collateral = collateralTokens
    .filter((t) => t.toLowerCase() !== loanToken.toLowerCase())
    .map((t) => tokens[t.toLowerCase()]?.symbol)
    .filter(Boolean);
  const tvlUsd = toUsd(totalUnits);
  return {
    pool: `${id.toLowerCase()}-${chain}`,
    chain,
    project: 'morpho-midnight',
    symbol: loan.symbol,
    tvlUsd,
    apyBase: rates.apyBase,
    ...(rates.apyBaseBorrow !== null && { apyBaseBorrow: rates.apyBaseBorrow }),
    underlyingTokens: [loanToken],
    token: null, // credit units live inside Midnight; without this the market id would be read as a token address
    poolMeta: [
      `Fixed Lend Maturing On ${maturityIso.slice(0, 10)}`,
      collateral.join(' / '),
    ]
      .filter(Boolean)
      .join(' · '),
    maturity: maturityIso,
    isFixedRate: true,
    totalSupplyUsd: tvlUsd,
    totalBorrowUsd: toUsd(owed),
    url: 'https://app.morpho.org',
  };
};

module.exports = {
  TAKE_EVENT,
  isRateTake,
  takeApys,
  interpolateTimestamp,
  logTimestamp,
  marketRates,
  minTakeUnits,
  buildPool,
};
