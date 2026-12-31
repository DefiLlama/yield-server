const sdk = require('@defillama/sdk');
const { request, gql } = require('graphql-request');

const utils = require('../utils');
const { addMerklRewardApy } = require('../merkl/merkl-additional-reward');

const chains = {
  ethereum: sdk.graph.modifyEndpoint(
    'FEtpnfQ1aqF8um2YktEkfzFD11ZKrfurvBLPeQzv9JB1'
  ),
  base: sdk.graph.modifyEndpoint(
    '4jGhpKjW4prWoyt5Bwk1ZHUwdEmNWveJcjEyjoTZWCY9'
  ),
};

const factories = {
  ethereum: '0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f',
  base: '0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6',
};

const query = gql`
  {
    pairs(first: 1000, orderBy: trackedReserveETH, orderDirection: desc block: {number: <PLACEHOLDER>}) {
      id
      reserve0
      reserve1
      volumeUSD
      volumeToken0
      volumeToken1
      token0 {
        symbol
        id
      }
      token1 {
        symbol
        id
      }
    }
  }
`;

const queryPrior = gql`
  {
    pairs (first: 1000 orderBy: trackedReserveETH orderDirection: desc block: {number: <PLACEHOLDER>}) { 
      id 
      volumeUSD 
      volumeToken0
      volumeToken1
    }
  }
`;

// The subgraph's tracked volumeUSD only counts whitelisted tokens, so a swap that moves
// only the other token — a round trip through the pair — adds no volumeUSD even though
// the pair keeps the 0.3% swap fee. Averaging both swapped legs in USD recovers the
// trade size the fee was charged on.
const swapVolumeUSD = (pool, prior) => {
  if (!prior) return null;
  if (pool.price0 === undefined || pool.price1 === undefined) return null;
  const volumeToken0 = Number(pool.volumeToken0) - Number(prior.volumeToken0);
  const volumeToken1 = Number(pool.volumeToken1) - Number(prior.volumeToken1);
  if (!Number.isFinite(volumeToken0) || !Number.isFinite(volumeToken1))
    return null;
  if (volumeToken0 < 0 || volumeToken1 < 0) return null;
  return (volumeToken0 * pool.price0 + volumeToken1 * pool.price1) / 2;
};

const TRANSIENT_GATEWAY_ERROR =
  /bad indexers|expected value at line 1|indexer not available/i;

const requestWithRetry = async (url, query, retries = 3, delayMs = 1000) => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await request(url, query);
    } catch (e) {
      if (attempt === retries || !TRANSIENT_GATEWAY_ERROR.test(e.message))
        throw e;
      await new Promise((resolve) => setTimeout(resolve, delayMs * 2 ** attempt));
    }
  }
};

const topLvl = async (
  chainString,
  url,
  query,
  queryPrior,
  version,
  timestamp
) => {
  const timestampForBlocks =
    timestamp != null ? Number(timestamp) : Math.floor(Date.now() / 1000);
  const [[block, blockPrior], [blockPrior7d]] = await Promise.all([
    utils.getBlocks(chainString, timestamp, [url]),
    utils.getBlocksByTime([timestampForBlocks - 604800], chainString),
  ]);

  // pull data
  let queryC = query;
  let queryPriorC = queryPrior;
  let [dataNow, dataPrior, dataPrior7d] = await Promise.all([
    requestWithRetry(url, queryC.replace('<PLACEHOLDER>', block)),
    requestWithRetry(url, queryPriorC.replace('<PLACEHOLDER>', blockPrior)),
    requestWithRetry(url, queryPriorC.replace('<PLACEHOLDER>', blockPrior7d)),
  ]);
  dataNow = dataNow.pairs;
  dataPrior = dataPrior.pairs;
  dataPrior7d = dataPrior7d.pairs;

  // calculate tvl
  dataNow = await utils.tvl(dataNow, chainString);

  const prior1dById = new Map(dataPrior.map((el) => [el.id, el]));
  const prior7dById = new Map(dataPrior7d.map((el) => [el.id, el]));

  // calculate apy
  dataNow = dataNow.map((el) => {
    const pool = utils.apy(el, dataPrior, dataPrior7d, version);
    const volumeUSD1d = swapVolumeUSD(el, prior1dById.get(el.id));
    const volumeUSD7d = swapVolumeUSD(el, prior7dById.get(el.id));
    if (volumeUSD1d === null || volumeUSD7d === null) return pool;

    const feeUSD1d = (volumeUSD1d * Number(pool.feeTier)) / 1e6;
    const feeUSD7d = (volumeUSD7d * Number(pool.feeTier)) / 1e6;
    return {
      ...pool,
      volumeUSD1d,
      volumeUSD7d,
      feeUSD1d,
      feeUSD7d,
      feeUSDyear1d: feeUSD1d * 365,
      feeUSDyear7d: feeUSD7d * 52,
      apy1d: ((feeUSD1d * 365) / pool.totalValueLockedUSD) * 100,
      apy7d: ((feeUSD7d * 52) / pool.totalValueLockedUSD) * 100,
    };
  });

  // with feeTo set, pairs mint 1/6 of the fee growth to the protocol, so lps earn 0.25%
  const { output: feeTo } = await sdk.api.abi.call({
    target: factories[chainString],
    abi: 'function feeTo() view returns (address)',
    chain: chainString,
  });
  const lpFeeShare = /^0x0{40}$/i.test(feeTo) ? 1 : 5 / 6;
  dataNow = dataNow.map((p) => ({
    ...p,
    apy1d: p.apy1d * lpFeeShare,
    apy7d: p.apy7d * lpFeeShare,
  }));

  return dataNow.map((p) => {
    const symbol = `${p.token0.symbol}-${p.token1.symbol}`;
    const underlyingTokens = [p.token0.id, p.token1.id];
    const token0 = underlyingTokens === undefined ? '' : underlyingTokens[0];
    const token1 = underlyingTokens === undefined ? '' : underlyingTokens[1];
    const chain = chainString === 'ethereum' ? 'mainnet' : chainString;
    const url = `https://app.uniswap.org/positions/create/v2?currencyA=${token0}&currencyB=${token1}&chain=${chain}`;

    return {
      pool: p.id,
      chain: utils.formatChain(chainString),
      project: 'uniswap-v2',
      symbol,
      tvlUsd: p.totalValueLockedUSD,
      apyBase: p.apy1d,
      apyBase7d: p.apy7d,
      underlyingTokens,
      url,
      volumeUsd1d: p.volumeUSD1d,
      volumeUsd7d: p.volumeUSD7d,
    };
  });
};

const main = async (timestamp = null) => {
  let data = (
    await Promise.all(
      Object.entries(chains).map(async ([chain, url]) => {
        try {
          console.log(`Fetching data for ${chain}...`);
          return await topLvl(chain, url, query, queryPrior, 'v2', timestamp);
        } catch (err) {
          console.log(chain, err);
          return [];
        }
      })
    )
  ).flat();

  const pools = await addMerklRewardApy(
    data.filter((p) => utils.keepFinite(p)),
    'uniswap'
  );

  return pools;
};

module.exports = {
  protocolId: '2197',
  timetravel: false,
  apy: main,
};
