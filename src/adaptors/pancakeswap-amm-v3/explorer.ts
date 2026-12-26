import * as sdk from '@defillama/sdk';
import axios from 'axios';

import utils from '../utils.js';

// https://explorer.pancakeswap.com/api/doc
export const EXPLORER_API = 'https://explorer.pancakeswap.com/api/cached/pools';
const EXLORER_API_REQUEST_TIMEOUT_MS = 15_000;

interface PancakeSwapExplorerDataToken {
  id: string;
  symbol: string;
  decimals: number | string;
}

interface PancakeSwapExplorerDataPoolList {
  rows: { id: string; tvlUSD: string }[];
  hasNextPage: boolean;
  endCursor: string;
}

interface PancakeSwapExplorerDataPool {
  id: string;
  token0: PancakeSwapExplorerDataToken;
  token1: PancakeSwapExplorerDataToken;
  feeTier: number | string;
  liquidity: string;
  tvlToken0: string;
  tvlToken1: string;
  totalVolumeUSD: string;
  volumeUSD24h: string;
  volumeUSD7d: string;
}

interface PancakeSwapExplorerDataPrior {
  id: string;
  volumeUSD: number;
}

interface PancakeSwapExplorerDataNow {
  id: string;
  totalValueLockedToken0: string;
  totalValueLockedToken1: string;
  volumeUSD: string;
  feeTier: string;
  liquidity: string;
  token0: PancakeSwapExplorerDataToken;
  token1: PancakeSwapExplorerDataToken;
}

interface PancakeSwapExplorerData {
  dataNow: PancakeSwapExplorerDataNow[];
  dataPrior: PancakeSwapExplorerDataPrior[];
  dataPrior7d: PancakeSwapExplorerDataPrior[];
}

const getPoolIds = async (chain: string, minTvlUsd: number) => {
  const poolIds: string[] = [];

  let after: string | undefined;
  let hasMorePools = true;
  while (hasMorePools) {
    const {
      data: { rows, hasNextPage, endCursor },
    } = (await utils.withRetry(() =>
      // The endpoint only includes pools traded in the last 24 hours
      axios.get(`${EXPLORER_API}/list`, {
        params: { protocols: 'v3', chains: chain, orderBy: 'tvlUSD', after },
        timeout: EXLORER_API_REQUEST_TIMEOUT_MS,
      })
    )) as { data: PancakeSwapExplorerDataPoolList };

    const poolsAboveMinTvlUsd = rows.filter(
      (p) => Number(p.tvlUSD) >= minTvlUsd
    );
    poolIds.push(...poolsAboveMinTvlUsd.map((p) => p.id));

    // The endpoint is sorted by TVL so a page with a pool below the minimum is also a stopping condition
    hasMorePools = hasNextPage && poolsAboveMinTvlUsd.length === rows.length;
    after = endCursor;
  }

  // A pool whose TVL changes while paging can be listed twice
  return [...new Set(poolIds)];
};

const getPools = async (chain: string, poolIds: string[]) => {
  const pools: PancakeSwapExplorerDataPool[] = await sdk.util.runInPromisePool({
    items: poolIds,
    concurrency: 10,
    processor: async (id: string) => {
      try {
        const { data } = (await utils.withRetry(() =>
          axios.get(`${EXPLORER_API}/v3/${chain}/${id}`, {
            timeout: EXLORER_API_REQUEST_TIMEOUT_MS,
          })
        )) as { data: PancakeSwapExplorerDataPool };
        return data;
      } catch (e) {
        console.error(
          `pancakeswap-amm-v3: ${chain} pool ${id} skipped: ${e.message}`
        );
        return null;
      }
    },
  });

  return pools.filter(Boolean);
};

export const getExplorerData = async (chain: string) => {
  const poolIds = await getPoolIds(chain, utils.MIN_TVL_USD);
  const pools = await getPools(chain, poolIds);

  return {
    dataNow: pools.map((pool) => ({
      id: pool.id,
      totalValueLockedToken0: pool.tvlToken0,
      totalValueLockedToken1: pool.tvlToken1,
      volumeUSD: pool.totalVolumeUSD,
      feeTier: String(pool.feeTier),
      liquidity: pool.liquidity,
      token0: pool.token0,
      token1: pool.token1,
    })),
    dataPrior: pools.map((pool) => ({
      id: pool.id,
      volumeUSD: Number(pool.totalVolumeUSD) - Number(pool.volumeUSD24h),
    })),
    dataPrior7d: pools.map((pool) => ({
      id: pool.id,
      volumeUSD: Number(pool.totalVolumeUSD) - Number(pool.volumeUSD7d),
    })),
  } satisfies PancakeSwapExplorerData;
};
