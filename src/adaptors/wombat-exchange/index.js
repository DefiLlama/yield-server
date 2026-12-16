const { gql, request } = require('graphql-request');
const sdk = require('@defillama/sdk');
const utils = require('../utils');
const config = require('./config.js');

const volumesQuery = gql`
  query Volumes($block: Int = 0) {
    assetsNow: assets {
      id
      symbol
      totalSharedFeeUSD
      liabilityUSD
    }
    assets24hAgo: assets(block: { number: $block }) {
      id
      symbol
      totalSharedFeeUSD
      liabilityUSD
    }
  }
`;

const aprQuery = gql`
  query Apr {
    assets(where: { id_not: "0x0000000000000000000000000000000000000000" }) {
      id
      symbol
      liabilityUSD
      totalSharedFeeUSD
      womBaseApr
      avgBoostedApr
      totalBonusTokenApr
      underlyingToken {
        id
      }
    }
  }
`;

const oneDay = 86400;

const apy = async () => {
  const apy_export = [];
  for (const chain in config) {
    try {
      const timestampPrior = +(new Date() / 1000).toFixed(0) - oneDay;

      const { chainBlocks } = await sdk.blocks.getBlocks(timestampPrior, [chain]);
      const blockPrior = chainBlocks[chain];

      const { assetsNow, assets24hAgo } = await request(
        config[chain]['APR_ENDPOINT'],
        volumesQuery,
        {
          block: +blockPrior,
        }
      );

      const { assets: aprs } = await request(
        config[chain]['APR_ENDPOINT'],
        aprQuery
      );

      // the subgraph's liabilityUSD is stale for some assets (BSC LP-HAY reads
      // $3.1M against a $494 on-chain liability), so read liability (WAD) on-chain
      const liabilities = await sdk.api2.abi.multiCall({
        chain,
        abi: 'uint256:liability',
        calls: aprs.map((pool) => pool.id),
        permitFailure: true,
      });
      const { pricesByAddress } = await utils.getPrices(
        [...new Set(aprs.map((pool) => pool.underlyingToken.id))],
        chain
      );

      aprs.map((pool, i) => {
        const aprData = aprs.find((apr) => apr.id === pool.id) || {};
        const feeNow = assetsNow.find((apr) => apr.id === pool.id) || {};
        const fee24hAgo = assets24hAgo.find((apr) => apr.id === pool.id) || {};

        const price = pricesByAddress[pool.underlyingToken.id.toLowerCase()];
        const tvlUsd =
          liabilities[i] != null && price
            ? (Number(liabilities[i]) / 1e18) * price
            : Number(pool.liabilityUSD) || 0;

        let apyBase =
          (((Number(feeNow.totalSharedFeeUSD) -
            Number(fee24hAgo.totalSharedFeeUSD)) /
            2) *
            365 *
            100) /
            tvlUsd || 0;

        let apyReward =
          (Number(aprData.womBaseApr) + Number(aprData.totalBonusTokenApr)) * 100;

        apy_export.push({
          pool: aprData.id,
          project: 'wombat-exchange',
          chain: chain,
          tvlUsd,
          symbol: pool.symbol,
          apyReward,
          apyBase,
          underlyingTokens: [pool.underlyingToken.id],
          rewardTokens: [config[chain]['WOM_ADDRESS']],
        });
      });
    } catch (e) {
      console.log(`wombat-exchange ${chain} failed: ${e.message}`);
    }
  }

  // remove dupes on lptoken
  return apy_export.filter(
    (v, i, a) => a.findIndex((v2) => v2.pool === v.pool) === i
  );
};

module.exports = {
  protocolId: '1700',
  apy,
  timetravel: false,
  url: 'https://app.wombat.exchange/pool',
};
