const sdk = require('@defillama/sdk');
const axios = require('axios');
const { getTotalSupply, getPriceApiData } = require('../utils');

const config = {
  ethereum: {
    tbill: '0xdd50C053C096CB04A3e3362E2b622529EC5f2e8a',
    priceOracle: '0xCe9a6626Eb99eaeA829D7fA613d5D0A2eaE45F40',
  },
  arbitrum: {
    tbill: '0xF84D28A8D28292842dD73D1c5F99476A80b6666A',
  },
  bsc: {
    tbill: '0x5b4681F0d7A01B817675F25892D3Ad73572FD1D9',
  },
  solana: {
    tbill: '4MmJVdwYN8LwvbGeCowYjSx7KoEi6BJWg8XXnW4fDDp6',
  },
  xrpl: {
    // TBL token issuer on XRPL
    issuer: 'rJNE2NNz83GJYtWVLwMvchDWEon3huWnFn',
    // subscription operator: holds unissued TBL inventory, excluded from supply
    vault: 'rB56JZWRKvpWNeyqM3QYfZwW4fS9YEyPWM',
    currency: 'TBL',
  },
};

// Use Ethereum oracle as the canonical price source (same underlying asset)
const CANONICAL_ORACLE = config.ethereum.priceOracle;
const project = 'openeden-tbill';
const symbol = 'TBILL';

const getBlock = (timestamp) =>
  getPriceApiData(`/block/ethereum/${timestamp}`).then((b) => b.height);

// Helper to fetch oracle price at a specific block
const getOraclePrice = (block) =>
  sdk.api.abi.call({
    target: CANONICAL_ORACLE,
    chain: 'ethereum',
    abi: 'uint256:latestAnswer',
    block,
  });

// Fetch XRPL circulating supply: issuer obligations excluding the vault (hot wallet)
const getXrplSupply = async () => {
  try {
    const response = await axios.post('https://xrplcluster.com/', {
      method: 'gateway_balances',
      params: [
        {
          account: config.xrpl.issuer,
          hotwallet: [config.xrpl.vault],
          ledger_index: 'validated',
        },
      ],
    });
    return Number(response.data?.result?.obligations?.[config.xrpl.currency] ?? 0);
  } catch (error) {
    console.error('OpenEden: Error fetching XRPL supply:', error.message);
    return 0;
  }
};

const apy = async () => {
  const [tvlEth, tvlArb, tvlBsc, tvlSol, tvlXrpl] = await Promise.all([
    sdk.api.erc20.totalSupply({
      target: config.ethereum.tbill,
      chain: 'ethereum',
    }),
    sdk.api.erc20.totalSupply({
      target: config.arbitrum.tbill,
      chain: 'arbitrum',
    }),
    sdk.api.erc20
      .totalSupply({
        target: config.bsc.tbill,
        chain: 'bsc',
      })
      .catch((error) => {
        console.error('OpenEden: Error fetching BSC supply:', error.message);
        return { output: 0 };
      }),
    getTotalSupply(config.solana.tbill).catch(() => 0),
    getXrplSupply(),
  ]);

  // TBILL uses 6 decimals on Ethereum and Arbitrum, 18 on BSC
  const supplyEth = tvlEth.output / 1e6;
  const supplyArb = tvlArb.output / 1e6;
  const supplyBsc = tvlBsc.output / 1e18;
  const supplySol = typeof tvlSol === 'number' ? tvlSol : 0;
  const supplyXrpl = tvlXrpl;

  const timestampNow = Math.floor(Date.now() / 1000);
  const timestamp7daysAgo = timestampNow - 86400 * 7;
  const timestamp30daysAgo = timestampNow - 86400 * 30;

  const [blockNow, block7daysAgo, block30daysAgo] = await Promise.all([
    getBlock(timestampNow),
    getBlock(timestamp7daysAgo),
    getBlock(timestamp30daysAgo),
  ]);

  // Fetch price from oracle at different points in time
  // Oracle updates once per business day (US), so using 30-day provides stability
  const [priceNow, price7daysAgo, price30daysAgo] = await Promise.all([
    getOraclePrice(blockNow),
    getOraclePrice(block7daysAgo),
    getOraclePrice(block30daysAgo),
  ]);

  // Oracle returns price with 8 decimals (Chainlink standard)
  const priceNowNum = priceNow.output / 1e8;
  const price7daysAgoNum = price7daysAgo.output / 1e8;
  const price30daysAgoNum = price30daysAgo.output / 1e8;

  // Calculate APR (linear, not compounded) - same approach as superstate-uscc
  // This handles business-day-only oracle updates better
  const apyBase7d =
    ((priceNowNum - price7daysAgoNum) / price7daysAgoNum) * (365 / 7) * 100;
  const apyBase =
    ((priceNowNum - price30daysAgoNum) / price30daysAgoNum) * (365 / 30) * 100;

  const pools = [
    {
      pool: `${config.ethereum.tbill.toLowerCase()}-ethereum`,
      chain: 'Ethereum',
      project,
      symbol,
      tvlUsd: supplyEth * priceNowNum,
      apyBase,
      apyBase7d,
      underlyingTokens: [config.ethereum.tbill],
      url: 'https://app.openeden.com/tbill?chain=mainnet',
    },
    {
      pool: `${config.arbitrum.tbill.toLowerCase()}-arbitrum`,
      chain: 'Arbitrum',
      project,
      symbol,
      tvlUsd: supplyArb * priceNowNum,
      apyBase,
      apyBase7d,
      underlyingTokens: [config.arbitrum.tbill],
      url: 'https://app.openeden.com/tbill?chain=arbitrum',
    },
  ];

  // Add BSC pool if supply > 0
  if (supplyBsc > 0) {
    pools.push({
      pool: `${config.bsc.tbill.toLowerCase()}-bsc`,
      chain: 'Binance',
      project,
      symbol,
      tvlUsd: supplyBsc * priceNowNum,
      apyBase,
      apyBase7d,
      underlyingTokens: [config.bsc.tbill],
      url: 'https://app.openeden.com/tbill?chain=bsc',
    });
  }

  // Add Solana pool if supply > 0
  if (supplySol > 0) {
    pools.push({
      pool: config.solana.tbill,
      chain: 'Solana',
      project,
      symbol,
      tvlUsd: supplySol * priceNowNum,
      apyBase,
      apyBase7d,
      underlyingTokens: [config.solana.tbill],
      url: 'https://app.openeden.com/tbill',
    });
  }

  // Add XRPL pool if supply > 0
  if (supplyXrpl > 0) {
    pools.push({
      pool: `${config.xrpl.issuer}-xrpl`,
      chain: 'Ripple',
      project,
      symbol: 'TBL',
      tvlUsd: supplyXrpl * priceNowNum,
      apyBase,
      apyBase7d,
      underlyingTokens: ['coingecko:openeden-tbill'],
      url: 'https://app.openeden.com/tbill?chain=xrpl',
    });
  }

  return pools;
};

module.exports = {
  protocolId: '3057',
  timetravel: false,
  apy,
  url: 'https://app.openeden.com/tbill',
};
