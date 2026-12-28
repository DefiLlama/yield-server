const { formatUnits } = require('ethers/lib/utils');

const SECONDS_PER_DAY = 86400;
// Live feeds go up to 50 days between two NAV updates; one silent for longer has stopped.
const STOPPED_FEED_DAYS = 60;

function computeAPY(tokenData) {
  try {
    const current = Number(formatUnits(tokenData.currentPrice, 18));
    const historical = Number(formatUnits(tokenData.historicalPrice, 18));

    if (historical === 0) return 0;

    const growth = current / historical;
    const days =
      (tokenData.currentTimestamp - tokenData.historicalTimestamp) /
      SECONDS_PER_DAY;

    if (days <= 0) return 0;

    // A price that halves is a round in another unit, not a loss.
    if (growth <= 0.5) return null;

    const feedAgeDays =
      (Date.now() / 1000 - tokenData.currentTimestamp) / SECONDS_PER_DAY;
    if (feedAgeDays > STOPPED_FEED_DAYS) return 0;

    const annualizationFactor = 365 / days;
    const apy = (Math.pow(growth, annualizationFactor) - 1) * 100;

    return Number(apy.toFixed(2));
  } catch (error) {
    return 0;
  }
}

module.exports = { computeAPY };
