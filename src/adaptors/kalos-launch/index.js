const sdk = require('@defillama/sdk');
const utils = require('../utils');

// stKalos: lock $KALOS for 1, 4 or 12 weeks, for a reward weight of 1x, 2x or 4x. Not ERC-4626: the principal comes back
// 1:1 and rewards are paid on top, in $KALOS. KalosBuyBurn buys them with trading fees.
const STKALOS = '0x0F972A7C0F901c77D9CE1D24B2a83911720ec5a0';
const KALOS = '0xE792555c82f3992D33311C6F81aC27d6F0B44384';
const CHAIN = 'elysium';
const DAY = 24 * 60 * 60;
const YEAR = 365 * DAY;
const ACC_PRECISION = 1e36;

const read = async (abi, block) =>
  (await sdk.api.abi.call({ target: STKALOS, abi, chain: CHAIN, block }))
    .output;

const apy = async () => {
  const now = Math.floor(Date.now() / 1000) - 60; // the block API can be a few seconds behind
  const [end, start] = await Promise.all(
    [now, now - DAY].map((t) => utils.getPriceApiData(`/block/${CHAIN}/${t}`))
  );
  const elapsed = end.timestamp - start.timestamp;
  if (!(elapsed > DAY / 2)) throw new Error('stKalos: no 24h block range');

  const [accEnd, accStart, principal, prices] = await Promise.all([
    read('uint256:accRewardPerWeight', end.height),
    read('uint256:accRewardPerWeight', start.height),
    read('uint256:totalPrincipal', end.height),
    utils.getPrices([KALOS], CHAIN),
  ]);

  const price = prices.pricesByAddress[KALOS.toLowerCase()];
  if (!price) throw new Error('stKalos: no $KALOS price');

  // $KALOS paid per unit of weight over the last 24h. A 1 week lock has weight 1 per $KALOS, so this is what the
  // shortest (unboosted) lock earns. Rewards don't compound by themselves: a simple rate, not compounded.
  const paid = Number(BigInt(accEnd) - BigInt(accStart)) / ACC_PRECISION;

  return [
    {
      pool: `${STKALOS}-${CHAIN}`.toLowerCase(),
      chain: utils.formatChain(CHAIN),
      project: 'kalos-launch',
      symbol: 'KALOS',
      tvlUsd: (Number(principal) / 1e18) * price, // stakes only, without the rewards still held for stakers
      apyBase: ((paid * YEAR) / elapsed) * 100,
      underlyingTokens: [KALOS],
      poolMeta: '1 week lock (1x). 4 weeks earn 2x, 12 weeks 4x',
      token: null, // stKalos can't be transferred and its balanceOf is the reward weight, not an amount of $KALOS
    },
  ];
};

module.exports = {
  protocolId: '9641',
  timetravel: false,
  apy,
  url: 'https://www.kalos.fun/kalos/stake',
};
