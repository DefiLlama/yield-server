const { getMintIncomePools } = require('../mintIncome');
const utils = require('../utils');

const url =
  'https://www.blackrock.com/cash/en-us/products/351891/blackrock-daily-reinvestment-stablecoin-reserve-vehicle';
const funds = [
  {
    symbol: 'BRSRV',
    address: '0x3078bcf707e457d3af2f938a2a478bbeea50a942',
    otherChains: { solana: '9rX4yuAirQkm5JC26v3oSfGencsxwjB8kkmgf2dwWe9N' },
  },
];
// In points. Ours is the middle of three weeks, so it trails by a day or two.
const MAX_GAP = 0.25;

const getPublishedYield = async () => {
  const page = await utils.getData(url);
  const [, value] =
    page.match(/col-oneWeekYield[\s\S]*?class="data">\s*(\d+(?:\.\d+)?)%/) ??
    [];
  if (!value) throw new Error('blackrock-brsrv: no 7-day yield on the page');
  return Number(value);
};

// The fund has one holder on Ethereum, so nobody confirms that a mint is income and not a
// purchase. BlackRock's own 7-day yield does.
const apy = async () => {
  const [pools, published] = await Promise.all([
    getMintIncomePools('blackrock-brsrv', funds),
    getPublishedYield(),
  ]);
  const { apyBase } = pools[0];
  if (Math.abs(apyBase - published) > MAX_GAP)
    throw new Error(
      `blackrock-brsrv: ${apyBase} on chain, ${published} published`
    );
  return pools;
};

module.exports = {
  protocolId: '9760',
  timetravel: false,
  apy,
  url,
};
