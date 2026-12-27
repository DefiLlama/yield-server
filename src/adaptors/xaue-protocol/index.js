const sdk = require('@defillama/sdk');
const utils = require('../utils');

const CHAIN = 'ethereum';
const XAUE = '0xd5d6840ed95f58faf537865dca15d5f99195f87a';
const XAUT = '0x68749665ff8d2d112fa859aa293f07a622782f38';
const ORACLE = '0x0618BD112C396060d2b37B537b3d92e757644169';

// The oracle gives the XAUt one XAUE redeems for, so the yield is in gold.
const apy = async () => {
  const [{ rate, apyBase }, supply, { pricesByAddress }] = await Promise.all([
    utils.getRateGrowth({
      chain: CHAIN,
      target: ORACLE,
      abi: 'uint256:getLatestPrice',
    }),
    sdk.api.erc20.totalSupply({ chain: CHAIN, target: XAUE }),
    utils.getPrices([XAUT], CHAIN),
  ]);
  const xautPerShare = rate / 1e18;

  return [
    {
      pool: `${XAUE}-${CHAIN}`,
      chain: utils.formatChain(CHAIN),
      project: 'xaue-protocol',
      symbol: 'XAUE',
      poolMeta: 'Yield in XAUt',
      tvlUsd: (supply.output / 1e18) * xautPerShare * pricesByAddress[XAUT],
      apyBase,
      pricePerShare: xautPerShare,
      underlyingTokens: [XAUT],
    },
  ].filter(utils.keepFinite);
};

module.exports = {
  protocolId: '7788',
  timetravel: false,
  apy,
  url: 'https://xaue.com',
};
