const sdk = require('@defillama/sdk');
const { utils: ethers } = require('ethers');
const utils = require('../utils');

const chain = 'bsc';
const usdc = '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d';
const dataStore = '0x7323e79dbffc5e8f734ac61a7fee1e762815e972';
const feeSource = '0x925b8a8979213d518a7cbba0f5fcc082c1184a1f';
const firstBlock = 141815925; // XFID launch
const firstTimestamp = 1798385114;

// https://api.ours.meme/api/v1/markets identifies the five XFID OLPs.
// The shared OLV holds these OLP receipts, so it is not a sixth pool.
const markets = {
  '0x8637505625b5f7742c9cc3859707e176fb59366a': 'BTC',
  '0x01e4751046fda19326e5703aeec5a40219188db1': 'XAU',
  '0xa8528bcc5b73e5443efe63317b39412553a01a3e': 'BNB',
  '0xf2c5c6385e38f51d046ce4c7fa67bf1c727bded8': 'SOL',
  '0x3bf698c54db31630e4bf3af0a1e258da2765d9e0': 'ETH',
};

const hash = (types, values) =>
  ethers.keccak256(ethers.defaultAbiCoder.encode(types, values));
const poolAmount = hash(['string'], ['POOL_AMOUNT']);

const apy = async () => {
  const { block, timestamp } = await sdk.blocks.getBlock(chain);
  const start = timestamp - 86400;
  const fromBlock =
    start < firstTimestamp
      ? firstBlock
      : (await sdk.blocks.getBlock(chain, start)).block + 1;
  const api = new sdk.ChainApi({ chain, block });
  const tokens = Object.keys(markets);
  const priceKey = `${chain}:${usdc}`;
  const [amounts, logs, prices] = await Promise.all([
    // The raw contract balance also includes trader collateral.
    api.multiCall({
      target: dataStore,
      abi: 'function getUint(bytes32) view returns (uint256)',
      calls: tokens.map((token) =>
        hash(['bytes32', 'address', 'address'], [poolAmount, token, usdc])
      ),
    }),
    sdk.getEventLogs({
      chain,
      target: feeSource,
      fromBlock,
      toBlock: block,
      onlyArgs: true,
      eventAbi:
        'event MemePoolDripped(address indexed market, uint256 amount, uint256 stillVesting)',
    }),
    utils.getPriceApiData(`/prices/current/${priceKey}`),
  ]);

  // Count only USDC released to LPs. Do not add queued rewards or the
  // companion MemePoolDonated event for the same release.
  const released = new Map();
  for (const log of logs) {
    const token = log.market.toLowerCase();
    released.set(token, (released.get(token) || 0n) + BigInt(log.amount));
  }

  const price = prices.coins[priceKey].price;
  return tokens.flatMap((token, i) => {
    const assets = Number(amounts[i]);
    if (!assets) return [];
    // Annualize the trailing day without extrapolating a partial launch day.
    const dailyRate = Number(released.get(token) || 0n) / assets;
    return [
      {
        pool: `${token}-${chain}`,
        token,
        chain: utils.formatChain(chain),
        project: 'ours',
        symbol: 'USDC',
        poolMeta: `XFID ${markets[token]} OLP`,
        underlyingTokens: [usdc],
        tvlUsd: (assets / 1e18) * price,
        apyBase: Math.expm1(365 * Math.log1p(dailyRate)) * 100,
      },
    ];
  });
};

module.exports = {
  timetravel: false,
  apy,
  url: 'https://ours.meme/lp',
};
