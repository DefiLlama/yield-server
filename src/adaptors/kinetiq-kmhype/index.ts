const sdk: typeof import('@defillama/sdk') = require('@defillama/sdk');
const BigNumber: typeof import('bignumber.js') = require('bignumber.js');
const utils: typeof import('../utils') = require('../utils');

type BigNumber = import('bignumber.js');

type Pool = import('../../types/Pool').Pool & {
  apyBase7d: number; // ideally this is defined by Pool.d.ts since apy handlers use it. Widening the type here to avoid touching shared type definitions.
};

const chain = 'hyperliquid';
const WHYPE = '0x5555555555555555555555555555555555555555';
const HYPE_PRICE_KEY = 'coingecko:hyperliquid';
const SECONDS_PER_DAY = 86_400;
const SECONDS_PER_YEAR = 365 * SECONDS_PER_DAY;
const ONE_KMHYPE = String(1e18);

// https://kinetiq.xyz/docs/contracts
const KMHYPE = '0x360C140E5344A1A0593D44B4ea6Fc7C3DAf0C473';
const KMHYPE_EX_MANAGER = '0x4ef8bBaceE867eFd6Faa684B30ecD12DF74C4A48';

const readUint = async (
  target: string,
  abi: string,
  params: string[] = [],
  block?: number
): Promise<BigNumber> => {
  const input = { chain, target, abi, params, block };
  const { output }: { output: unknown } = await sdk.api.abi.call(input);
  if (typeof output !== 'string' || !/^\d+$/.test(output)) {
    throw new Error(`Unexpected ${abi} output from ${target}: ${output}`);
  }
  return new BigNumber(output);
};

/**
 * HYPE per kmHYPE in wei
 */
const rateAt = (block: number): Promise<BigNumber> => {
  return readUint(
    KMHYPE_EX_MANAGER,
    'function EXLSTToHYPE(uint256 shares) view returns (uint256)',
    [ONE_KMHYPE],
    block
  );
};

const getHypePrice = async (): Promise<number> => {
  const {
    coins,
  }: {
    coins?: Record<string, { price?: number }>;
  } = await utils.getPriceApiData(`/prices/current/${HYPE_PRICE_KEY}`);

  const price = coins?.[HYPE_PRICE_KEY]?.price;
  if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
    throw new Error(`Missing ${HYPE_PRICE_KEY} price`);
  }

  return price;
};

const apy = async (): Promise<Pool[]> => {
  const now = Math.floor(Date.now() / 1000);
  const [blockNow, block7dAgo, hypePriceUsd] = await Promise.all([
    sdk.api.util.lookupBlock(now, { chain }),
    sdk.api.util.lookupBlock(now - 7 * SECONDS_PER_DAY, { chain }),
    getHypePrice(),
  ]);
  const [rateNow, rate7dAgo, kmhypeTotalSupply] = await Promise.all([
    rateAt(blockNow.block),
    rateAt(block7dAgo.block),
    readUint(KMHYPE, 'erc20:totalSupply', [], blockNow.block),
  ]);

  const hypePerKmhype = rateNow.div(1e18);

  // RewardEventReported lands about once a day, so a 1-day diff is 0 on a missed report and about double when two
  // reports fall in the window. A 7-day change, annualised over the blocks' own timestamps, covers every report in the
  // week.
  const apyBase = rateNow
    .minus(rate7dAgo)
    .div(rate7dAgo)
    .times(SECONDS_PER_YEAR / (blockNow.timestamp - block7dAgo.timestamp))
    .times(100)
    .toNumber();

  return [
    {
      pool: `${KMHYPE}-${chain}`,
      chain,
      project: 'kinetiq-kmhype',
      symbol: 'kmHYPE',
      token: KMHYPE,
      underlyingTokens: [WHYPE],
      apyBase,
      apyBase7d: apyBase,
      pricePerShare: hypePerKmhype.toNumber(),
      tvlUsd: kmhypeTotalSupply
        .div(1e18)
        .times(hypePerKmhype) // Values the HYPE backing, not kmHYPE's market price, which can trade below it.
        .times(hypePriceUsd)
        .toNumber(),
      url: 'https://markets.xyz',
      isIntrinsicSource: true,
    },
  ];
};

module.exports = {
  protocolId: '7122',
  timetravel: false,
  apy,
};
