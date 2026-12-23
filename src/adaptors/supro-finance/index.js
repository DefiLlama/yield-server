const sdk = require('@defillama/sdk');
const axios = require('axios');
const utils = require('../utils');

const chain = 'bsc';
const vault = '0x2795f40bf9a20575125a8f42daa6461b4c0e5615';
const usdt = '0x55d398326f99059ff775485246999027b3197955';
const day = 86400;

const isValidBlock = (block) =>
  Number.isSafeInteger(block?.block) &&
  block.block > 0 &&
  Number.isSafeInteger(block.timestamp) &&
  block.timestamp > 0;

// Some BSC nodes prune historical state. Retry RPC failures at the same block.
const readHistorical = (read) =>
  sdk.chains.rpc.withRetry(read, {
    shouldRetry: (error) => error.isRpcFailure === true,
  });

const isValid = (api) =>
  api.call({ target: vault, abi: 'bool:isTotalAssetsValid' });

const getPps = async (api) => {
  const assets = await api.call({
    target: vault,
    abi: 'function convertToAssets(uint256) view returns (uint256)',
    params: ['1000000000000000000'],
  });
  return Number(assets) / 1e18;
};

const apy = async () => {
  const key = `${chain}:${usdt}`;
  const [head, { data: prices }] = await Promise.all([
    sdk.blocks.getLatestBlock(chain),
    axios.get(utils.proUrl(`/coins/prices/current/${key}`)),
  ]);
  if (!isValidBlock(head)) return [];

  const withhold = (reason) => {
    console.warn(
      `supro-finance: no quote at BSC block ${head.block}: ${reason}`
    );
    return [];
  };

  const price = prices?.coins?.[key]?.price;
  if (!Number.isFinite(price) || price <= 0)
    return withhold('missing or invalid USDT price');

  const past = await sdk.blocks.getBlock(chain, head.timestamp - 30 * day);
  if (
    !isValidBlock(past) ||
    past.block >= head.block ||
    past.timestamp >= head.timestamp
  )
    return withhold('invalid historical block');
  const elapsedSeconds = head.timestamp - past.timestamp;

  const current = new sdk.ChainApi({ chain, block: head.block });
  const previous = new sdk.ChainApi({ chain, block: past.block });
  const [currentValid, pastValid] = await Promise.all([
    isValid(current),
    readHistorical(() => isValid(previous)),
  ]);
  if (currentValid !== true || pastValid !== true)
    return withhold('invalid current or historical valuation');

  const [assets, pricePerShare, pastPps] = await Promise.all([
    current.call({ target: vault, abi: 'uint256:totalAssets' }),
    getPps(current),
    readHistorical(() => getPps(previous)),
  ]);
  if (![pricePerShare, pastPps].every((pps) => Number.isFinite(pps) && pps > 0))
    return withhold('invalid current or historical PPS');

  const tvlUsd = (Number(assets) / 1e18) * price;
  if (!Number.isFinite(tvlUsd) || tvlUsd <= 0)
    return withhold('invalid vault TVL');

  const apyBase =
    ((pricePerShare / pastPps) ** (31536000 / elapsedSeconds) - 1) * 100;
  if (!Number.isFinite(apyBase))
    return withhold('non-finite annualized return');

  return [
    {
      pool: `${vault}-${chain}`,
      project: 'supro-finance',
      chain: utils.formatChain(chain),
      symbol: 'USDT',
      token: vault,
      underlyingTokens: [usdt],
      poolMeta: 'supUSDT | 30d APY includes project subsidy',
      tvlUsd,
      pricePerShare,
      apyBase,
    },
  ];
};

module.exports = {
  protocolId: '9663',
  timetravel: false,
  apy,
  url: 'https://app.suprofinance.xyz/',
};
