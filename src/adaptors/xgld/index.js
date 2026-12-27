const sdk = require('@defillama/sdk');
const utils = require('../utils');

const CHAIN = 'bsc';
const XGLD = '0xe60106a5cab7e7c64830919d36ab20caaf50ac91';
const XAUT = '0x21caef8a43163eea865baee23b9c2e327696a3bf';
const ORACLE = '0x7Bbe7FDCd6BdFFd7F767a9531b6210b87b3e46E7';

// The oracle gives the XAUt behind one XGLD, so the yield is in gold.
const apy = async () => {
  const [{ rate, apyBase }, supply, { pricesByAddress }] = await Promise.all([
    utils.getRateGrowth({
      chain: CHAIN,
      target: ORACLE,
      abi: 'uint256:exchangeRate',
    }),
    sdk.api.erc20.totalSupply({ chain: CHAIN, target: XGLD }),
    utils.getPrices([XAUT], CHAIN),
  ]);
  const xautPerShare = rate / 1e6;

  return [
    {
      pool: `${XGLD}-${CHAIN}`,
      chain: utils.formatChain(CHAIN),
      project: 'xgld',
      symbol: 'XGLD',
      poolMeta: 'Yield in XAUt',
      tvlUsd: (supply.output / 1e6) * xautPerShare * pricesByAddress[XAUT],
      apyBase,
      pricePerShare: xautPerShare,
      underlyingTokens: [XAUT],
    },
  ].filter(utils.keepFinite);
};

module.exports = {
  protocolId: '8286',
  timetravel: false,
  apy,
  url: 'https://evm.unitas.so/xgld',
};
