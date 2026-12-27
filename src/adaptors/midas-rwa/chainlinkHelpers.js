const sdk = require('@defillama/sdk');
const basicDataFeedAbi = require('./abi/basicDatafeedAbi.json');
const utils = require('../utils');

const SECONDS_PER_DAY = 86400;
// Several feeds (e.g. mM1USD) only update every ~2 weeks, so a 6-day lookback
// always lands on the previous round and annualizes a single NAV step. A 30-day
// window spans several rounds on sparse feeds and smooths step-wise accrual.
const LOOKBACK_DAYS = 30;
// Some feeds open with setup values, such as 101 or 100000 before a token's
// first price of 1. An early round is one of these when the price then leaves
// this range in a single update. A loss of up to 20% still counts.
const EARLY_ROUNDS = 5;
const EARLY_STEP_RANGE = [0.8, 1.1];

// Get aggregator address from data feed contract
async function getAggregatorAddress(dataFeedAddress, chain) {
  try {
    const result = await sdk.api.abi.call({
      target: dataFeedAddress,
      abi: 'function aggregator() view returns (address)',
      chain: chain,
    });

    return result.output;
  } catch (error) {
    console.warn(
      `MidasRWA: Failed to get aggregator address for ${dataFeedAddress} on ${chain}:`,
      error.message
    );
    return null;
  }
}

// Get latest round data from aggregator
async function getLatestRound(aggregatorAddress, chain) {
  const result = await sdk.api.abi.call({
    target: aggregatorAddress,
    abi: basicDataFeedAbi.find((m) => m.name === 'latestRoundData'),
    chain: chain,
  });

  if (!result.output) {
    return null;
  }

  const [roundId, answer, , updatedAt] = result.output;
  return {
    roundId: Number(roundId),
    answer: BigInt(answer),
    updatedAt: Number(updatedAt),
  };
}

// Get round data at specific block
async function getRoundAtBlock(aggregatorAddress, chain, block) {
  const result = await sdk.api.abi.call({
    target: aggregatorAddress,
    abi: basicDataFeedAbi.find((m) => m.name === 'latestRoundData'),
    chain: chain,
    block: block,
  });

  if (!result.output) {
    return null;
  }

  const [roundId, answer, , updatedAt] = result.output;
  return {
    roundId: Number(roundId),
    answer: BigInt(answer),
    updatedAt: Number(updatedAt),
  };
}

// Get specific round by ID
async function getRoundById(aggregatorAddress, chain, roundId) {
  const result = await sdk.api.abi.call({
    target: aggregatorAddress,
    abi: basicDataFeedAbi.find((m) => m.name === 'getRoundData'),
    chain: chain,
    params: [roundId],
  });

  if (!result.output) {
    return null;
  }

  const [, answer, , updatedAt] = result.output;
  return {
    roundId: Number(roundId),
    answer: BigInt(answer),
    updatedAt: Number(updatedAt),
  };
}

// Error signatures returned by RPCs that do not hold state for the requested
// historical block (non-archive nodes or pruned history).
const MISSING_ARCHIVE_STATE_RE =
  /missing trie node|metadata is not found|header not found|state (is )?not available|no state|pruned|archive/i;

function isMissingArchiveStateError(error) {
  return MISSING_ARCHIVE_STATE_RE.test(String(error?.message ?? error));
}

// Get historical price data with fallback
async function getHistoricalPrice(
  aggregatorAddress,
  chain,
  latestRound,
  firstRoundId
) {
  const historicalTimestamp =
    latestRound.updatedAt - LOOKBACK_DAYS * SECONDS_PER_DAY;

  // A feed younger than the lookback has no round at the target block, so
  // measure from its first round instead: the longest window it has.
  const firstRound = await getRoundById(
    aggregatorAddress,
    chain,
    firstRoundId
  ).catch(() => null);
  if (firstRound && firstRound.updatedAt > historicalTimestamp) {
    return firstRound;
  }

  const [historicalBlock] = await utils.getBlocksByTime(
    [historicalTimestamp],
    chain
  );

  try {
    const historicalData = await getRoundAtBlock(
      aggregatorAddress,
      chain,
      historicalBlock
    );

    if (!historicalData) {
      console.warn(
        `MidasRWA: No historical price data available at block ${historicalBlock} for ${aggregatorAddress}`
      );
      return null;
    }

    // If same roundId, try previous round
    if (historicalData.roundId === latestRound.roundId) {
      console.warn(
        `MidasRWA: Same roundId (${historicalData.roundId}) at historical block, trying previous round`
      );

      const previousRoundId = latestRound.roundId - 1;
      const previousRound = await getRoundById(
        aggregatorAddress,
        chain,
        previousRoundId
      );

      if (!previousRound) {
        console.warn(
          `MidasRWA: No previous round data available for round ${previousRoundId}`
        );
        return null;
      }

      return previousRound;
    }

    return historicalData;
  } catch (error) {
    // Reading a past round through an archive call needs archive state, which
    // some public RPCs (e.g. Robinhood Chain) do not serve. Only in that case
    // fall back to the previous round: `getRoundData` is a plain storage read
    // at head and each round carries its own `updatedAt`, so computeAPY still
    // annualizes over the real interval. Any other error is left as before.
    if (!isMissingArchiveStateError(error)) {
      console.warn(
        `MidasRWA: Failed to fetch historical price data at block ${historicalBlock} for ${aggregatorAddress}:`,
        error.message
      );
      return null;
    }

    console.warn(
      `MidasRWA: No archive state at block ${historicalBlock} for ${aggregatorAddress}, falling back to previous round:`,
      error.message
    );
    const previousRoundId = latestRound.roundId - 1;
    const previousRound = await getRoundById(
      aggregatorAddress,
      chain,
      previousRoundId
    ).catch(() => null);

    if (!previousRound) {
      console.warn(
        `MidasRWA: No previous round data available for round ${previousRoundId}`
      );
      return null;
    }

    return previousRound;
  }
}

async function isSetupRound(aggregatorAddress, chain, round, latestRound) {
  let previous = round;
  const last = Math.min(EARLY_ROUNDS + 1, latestRound.roundId);
  while (previous.roundId < last) {
    const next = await getRoundById(
      aggregatorAddress,
      chain,
      previous.roundId + 1
    );
    const step = Number(next.answer) / Number(previous.answer);
    if (!(step >= EARLY_STEP_RANGE[0] && step <= EARLY_STEP_RANGE[1]))
      return true;
    previous = next;
  }
  return false;
}

// Get latest and historical price data for APY calculation
async function getPriceData(aggregatorAddress, chain, firstRoundId = 1) {
  try {
    const latestRound = await getLatestRound(aggregatorAddress, chain);

    if (!latestRound) {
      return null;
    }

    // Skip if only first round available
    if (latestRound.roundId === 1) {
      console.warn(
        `MidasRWA: Skipping ${aggregatorAddress} - only first round available (roundId: 1), no historical data`
      );
      return null;
    }

    const historicalRound = await getHistoricalPrice(
      aggregatorAddress,
      chain,
      latestRound,
      firstRoundId
    );

    if (!historicalRound) {
      return null;
    }

    if (
      await isSetupRound(aggregatorAddress, chain, historicalRound, latestRound)
    ) {
      console.warn(
        `MidasRWA: Skipping ${aggregatorAddress} on ${chain} - round ${historicalRound.roundId} stands apart from the rounds after it`
      );
      return null;
    }

    return {
      latest: latestRound,
      historical: historicalRound,
    };
  } catch (error) {
    console.warn(
      `MidasRWA: Failed to fetch price data for ${aggregatorAddress}:`,
      error.message
    );
    return null;
  }
}

module.exports = {
  getAggregatorAddress,
  getPriceData,
};
