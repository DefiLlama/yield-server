const sdk = require('@defillama/sdk');
const { getPriceApiData } = require('../utils');

const chain = 'hyperliquid';
const hlhype = '0xbee62d1b61af920098873bd0336b46a5efdc0e83';
const manager = '0xc445ba9b8e27e083889ee4ac2ed3415e4bc675f6';
const whype = '0x5555555555555555555555555555555555555555';
const WEEK = 7 * 86400;
const YEAR = 365 * 86400;

const getBatchAbi = {
  name: 'getBatch',
  type: 'function',
  stateMutability: 'view',
  inputs: [{ name: 'index', type: 'uint256' }],
  outputs: [
    {
      name: '',
      type: 'tuple',
      components: [
        { name: 'hlhypeProcessed', type: 'uint256' },
        { name: 'snapshotExchangeRate', type: 'uint256' },
        { name: 'slashedExchangeRate', type: 'uint256' },
        { name: 'slashed', type: 'bool' },
        { name: 'finalizedAt', type: 'uint256' },
      ],
    },
  ],
};

const call = (abi) =>
  sdk.api.abi.call({ chain, target: manager, abi }).then((r) => r.output);

const apy = async () => {
  const [rate, totalBalance, batchCount, prices] = await Promise.all([
    call('uint256:exchangeRate'),
    call('uint256:totalBalance'),
    call('uint256:getBatchesLength'),
    getPriceApiData('/prices/current/coingecko:hyperliquid'),
  ]);

  // exchangeRate() reads HyperCore precompiles, which return current state at
  // any block, so the past rate comes from the snapshot each withdrawal batch
  // stores. Batches finalize at most once a day, so the last 9 include one
  // finalized over a week ago.
  const now = Math.floor(Date.now() / 1000);
  const start = Math.max(0, Number(batchCount) - 9);
  const { output: batches } = await sdk.api.abi.multiCall({
    chain,
    abi: getBatchAbi,
    calls: Array.from({ length: Number(batchCount) - start }, (_, i) => ({
      target: manager,
      params: [start + i],
    })),
  });
  const base = batches
    .map((b) => b.output)
    .reverse()
    .find((b) => {
      const at = Number(b.finalizedAt);
      return at > 0 && at <= now - WEEK;
    });
  if (!base) throw new Error('No hlHYPE batch finalized over a week ago');

  const growth = Number(rate) / Number(base.snapshotExchangeRate);
  const elapsed = now - Number(base.finalizedAt);
  const apyBase = (growth ** (YEAR / elapsed) - 1) * 100;

  const hypePrice = prices.coins['coingecko:hyperliquid']?.price;
  if (!hypePrice) throw new Error('Missing HYPE price');

  return [
    {
      pool: `${hlhype}-${chain}`,
      chain: 'Hyperliquid L1',
      project: 'hyperlink-hlhype',
      symbol: 'hlHYPE',
      token: hlhype,
      underlyingTokens: [whype],
      isIntrinsicSource: true,
      tvlUsd: (Number(totalBalance) / 1e18) * hypePrice,
      apyBase,
      pricePerShare: Number(rate) / 1e18,
      url: 'https://app.hyperlink.xyz/stake',
    },
  ];
};

module.exports = { protocolId: '9666', timetravel: false, apy };
