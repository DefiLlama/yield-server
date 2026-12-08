const sdk = require('@defillama/sdk');
const utils = require('../utils');
const {
  TAKE_EVENT,
  logTimestamp,
  marketRates,
  minTakeUnits,
  buildPool,
} = require('./math');

const MIDNIGHT = {
  ethereum: '0x471686c42792F93528B000beF54bC10E3aa2045f',
  base: '0xAdedD8ab6dE832766Fedf0FaC4992E5C4D3EA18A',
};

// A market's rate comes from its Takes of the last 30 days; markets without one are not listed.
const WINDOW = 30 * 86400;

const ABI = {
  toMarket:
    'function toMarket(bytes32 id) view returns ((uint256 chainId, address midnight, address loanToken, (address token, uint256 lltv, uint256 liquidationCursor, address oracle)[] collateralParams, uint256 maturity, uint256 rcfThreshold, address enterGate, address liquidatorGate))',
  marketState:
    'function marketState(bytes32 id) view returns (uint128 totalUnits, uint128 lossFactor, uint128 withdrawable, uint128 continuousFeeCredit, uint16 settlementFeeCbp0, uint16 settlementFeeCbp1, uint16 settlementFeeCbp2, uint16 settlementFeeCbp3, uint16 settlementFeeCbp4, uint16 settlementFeeCbp5, uint16 settlementFeeCbp6, uint32 continuousFee, uint8 tickSpacing)',
};

const getChainPools = async (chain, now) => {
  const target = MIDNIGHT[chain];
  const [[fromBlock], head] = await Promise.all([
    utils.getBlocksByTime([now - WINDOW], chain),
    sdk.api.util.getLatestBlock(chain),
  ]);
  const from = { block: fromBlock, timestamp: now - WINDOW };
  const to = { block: head.number, timestamp: head.timestamp };

  const logs = await sdk.getEventLogs({
    target,
    eventAbi: TAKE_EVENT,
    fromBlock,
    toBlock: head.number,
    chain,
  });
  const takesById = {};
  for (const log of logs) {
    const { args } = log;
    // fromBlock is only near the cutoff, so drop the Takes it lets in from before it
    const timestamp = logTimestamp(log, from, to);
    if (timestamp < from.timestamp) continue;
    (takesById[args.id_] ??= []).push({
      units: args.units,
      buyerAssets: args.buyerAssets,
      sellerAssets: args.sellerAssets,
      buyerPendingFeeIncrease: args.buyerPendingFeeIncrease,
      totalUnitsDelta: args.totalUnitsDelta,
      timestamp,
    });
  }
  const ids = Object.keys(takesById);
  if (!ids.length) return [];

  const calls = ids.map((id) => ({ target, params: [id] }));
  const [markets, states] = await Promise.all(
    [ABI.toMarket, ABI.marketState].map((abi) =>
      sdk.api.abi.multiCall({ abi, calls, chain, permitFailure: true })
    )
  );

  const addresses = new Set();
  for (const { output } of markets.output) {
    if (!output) continue;
    addresses.add(output.loanToken.toLowerCase());
    output.collateralParams.forEach((c) =>
      addresses.add(c.token.toLowerCase())
    );
  }
  const coins = await utils.getPriceApiCoins(
    [...addresses].map((a) => `${chain}:${a}`)
  );
  const tokens = {};
  for (const [key, { symbol, decimals, price }] of Object.entries(coins)) {
    tokens[key.split(':')[1].toLowerCase()] = { symbol, decimals, price };
  }
  // getPriceApiCoins logs a failed request and returns no prices; fail the chain rather than list nothing
  const loanTokens = markets.output
    .filter(({ output }) => output)
    .map(({ output }) => output.loanToken.toLowerCase());
  if (!loanTokens.some((t) => tokens[t]?.price > 0))
    throw new Error(`no loan token price on ${chain}`);

  return ids
    .map((id, i) => {
      const market = markets.output[i].output;
      const state = states.output[i].output;
      if (!market || !state) return null;
      const minUnits = minTakeUnits(tokens[market.loanToken.toLowerCase()]);
      if (minUnits === null) return null;
      const maturity = Number(market.maturity);
      return buildPool({
        chain,
        id,
        loanToken: market.loanToken,
        maturity,
        collateralTokens: market.collateralParams.map((c) => c.token),
        totalUnits: BigInt(state.totalUnits),
        withdrawable: BigInt(state.withdrawable),
        lossFactor: BigInt(state.lossFactor),
        rates: marketRates(takesById[id], maturity, minUnits),
        tokens,
        now,
      });
    })
    .filter(Boolean);
};

// A failing chain is logged and skipped so it does not discard the other chain's pools; all failing throws.
const apy = async () => {
  const now = Math.floor(Date.now() / 1000);
  const chains = Object.keys(MIDNIGHT);
  const results = await Promise.allSettled(
    chains.map((chain) => getChainPools(chain, now))
  );
  results.forEach((r, i) => {
    if (r.status === 'rejected')
      console.error(
        `morpho-midnight: skipping ${chains[i]}: ${r.reason?.message}`
      );
  });
  if (results.every((r) => r.status === 'rejected')) throw results[0].reason;
  return results.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
};

module.exports = {
  protocolId: '8264',
  timetravel: false,
  apy,
  url: 'https://app.morpho.org',
};
