const sdk = require('@defillama/sdk');
const utils = require('../utils');

const OALS2T = {
  plume_mainnet: '0x04e5a6f7ee9977d38f57945c31b72178c9cf1c06',
  ethereum: '0xe594bb8368c553698e2a781914ab1fba10315008',
};

// The Nest vault nOPAL has its own pool in plume-vaults, so the OALS2T it holds is left out here.
const NOPAL = '0x119dd7daff816f29d7ee47596ae5e4bdc4299165';

const chainPool = async (chain) => {
  const token = OALS2T[chain];
  const [{ rate, apyBase }, supply, nopalBalance] = await Promise.all([
    utils.getRateGrowth({ chain, target: token, abi: 'uint256:sharePrice' }),
    sdk.api.erc20.totalSupply({ chain, target: token }),
    sdk.api.erc20.balanceOf({ chain, target: token, owner: NOPAL }),
  ]);
  const sharePrice = rate / 1e18;

  return {
    pool: `${token}-${chain}`,
    chain: utils.formatChain(chain),
    project: 'blackopal',
    symbol: 'OALS2T',
    poolMeta: 'LiquidStone II',
    tvlUsd: ((supply.output - nopalBalance.output) / 1e18) * sharePrice,
    apyBase,
    pricePerShare: sharePrice,
  };
};

const apy = async () => {
  const pools = await Promise.all(Object.keys(OALS2T).map(chainPool));
  return pools.filter((p) => p.tvlUsd > 0 && utils.keepFinite(p));
};

module.exports = {
  protocolId: '7943',
  timetravel: false,
  apy,
  url: 'https://www.blackopal.finance',
};
