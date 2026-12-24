const exclude = require('./exclude');

const isPoolTvlWithinInsertBounds = ({
  tvlUsd,
  lowerBoundTvlUsd,
  wasVisibleLastRun,
}) => {
  if (!Number.isFinite(tvlUsd) || tvlUsd > exclude.boundaries.tvlUsdDB.ub) {
    return false;
  }

  if (lowerBoundTvlUsd >= exclude.boundaries.tvlUsdDB.lb) {
    return true;
  }

  return wasVisibleLastRun && tvlUsd >= 0;
};

module.exports = { isPoolTvlWithinInsertBounds };
