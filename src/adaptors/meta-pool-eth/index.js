const axios = require('axios');
const sdk = require('@defillama/sdk');

const abi = require('./abi.json');
const { getPriceApiUrl, getPriceApiData } = require('../utils');

// Old mpETH vault 0x48AFbBd342F64EF8a9Ab1C143719b63C2AD81710 is not listed: it was free-minted on
// 2025-06-17 (9,785 unbacked mpETH) and the pre-exploit position was reissued 1:1 as spETH in block
// 22776239. Its totalAssets() follows the inflated supply and the contract holds no ETH or WETH.
const spETH = '0xD06f6a56c5f599cB375B616DF306f32B7F6f4A0E';
const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';

const convertToAssetsAbi = abi.find((m) => m.name === 'convertToAssets');
const totalAssetsAbi = abi.find((m) => m.name === 'totalAssets');

const apy = async () => {
  const now = Math.floor(Date.now() / 1000);
  const timestamp1dayAgo = now - 86400;
  const timestamp7dayAgo = now - 86400 * 7;
  const [block1d, block7d] = await Promise.all([
    getPriceApiData(`/block/ethereum/${timestamp1dayAgo}`),
    getPriceApiData(`/block/ethereum/${timestamp7dayAgo}`),
  ]);
  const block1dayAgo = block1d.height;
  const block7dayAgo = block7d.height;

  const amount = 1000000000000000000n;

  const [spRates, spAssets, priceRes] = await Promise.all([
    // spETH exchange rates: current, 1d ago, 7d ago
    Promise.all([
      sdk.api.abi.call({ target: spETH, abi: convertToAssetsAbi, params: [amount] }),
      sdk.api.abi.call({ target: spETH, abi: convertToAssetsAbi, params: [amount], block: block1dayAgo }),
      sdk.api.abi.call({ target: spETH, abi: convertToAssetsAbi, params: [amount], block: block7dayAgo }),
    ]),
    // totalAssets for TVL
    sdk.api.abi.call({ target: spETH, abi: totalAssetsAbi }),
    // ETH price
    axios.get(getPriceApiUrl('/prices/current/coingecko:ethereum')),
  ]);

  const ethPrice = priceRes.data.coins['coingecko:ethereum'].price;

  const calcApy = (rates) => {
    const apyBase = ((rates[0].output - rates[1].output) / rates[1].output) * 365 * 100;
    const apyBase7d = ((rates[0].output - rates[2].output) / rates[2].output / 7) * 365 * 100;
    const pricePerShare = Number(rates[0].output) / 1e18;
    return { apyBase, apyBase7d, pricePerShare };
  };

  return [
    {
      pool: spETH,
      project: 'meta-pool-eth',
      chain: 'ethereum',
      symbol: 'spETH',
      tvlUsd: (spAssets.output / 1e18) * ethPrice,
      ...calcApy(spRates),
      underlyingTokens: [WETH],
      isIntrinsicSource: true,
    },
  ];
};

module.exports = {
  protocolId: '3405',
  apy,
  url: 'https://www.metapool.app/stake?token=ethereum',
};
