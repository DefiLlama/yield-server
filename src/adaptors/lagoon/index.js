const { request, gql } = require('graphql-request');

const GRAPH_URL = 'https://api.lagoon.finance/query';
const CHAINS = {
  ethereum: 1,
  base: 8453,
  tac: 239,
  arbitrum: 42161,
  linea: 59144,
  plasma: 9745,
  avalanche: 43114,
  monad: 143,
};

const APY_FIELDS = ['weeklyApr', 'monthlyApr', 'yearlyApr', 'inceptionApr'];

// Lagoon computes trailing 7d/30d/365d/inception net APRs (excluding extra
// yields) and returns null for a window with no recent settlement. Prefer the
// shortest positive window so open vaults remain listed when weeklyApr is null
// or negative, instead of being dropped or clamped to a 0% APY.
const getVaultApy = (state) => {
  const values = APY_FIELDS.map(
    (field) => state?.[field]?.linearNetAprWithoutExtraYields
  ).filter(Number.isFinite);

  return values.find((value) => value > 0) ?? values[0] ?? null;
};

const gqlQueries = {
  vaultsData: gql`
    query GetVaultsData($chainId: Int!, $skip: Int!) {
      vaults(
        first: 100
        skip: $skip
        where: { chainId_in: [$chainId], isVisible_eq: true }
      ) {
        pageInfo {
          hasNextPage
        }
        items {
          id
          address
          chain {
            id
          }
          symbol
          asset {
            address
            decimals
            symbol
          }
          state {
            state
            totalAssetsUsd
            weeklyApr {
              linearNetAprWithoutExtraYields
            }
            monthlyApr {
              linearNetAprWithoutExtraYields
            }
            yearlyApr {
              linearNetAprWithoutExtraYields
            }
            inceptionApr {
              linearNetAprWithoutExtraYields
            }
          }
        }
      }
    }
  `,
};

const apy = async () => {
  let pools = [];

  for (const [chain, chainId] of Object.entries(CHAINS)) {
    // Fetch vaults data with pagination
    let allVaults = [];
    let skip = 0;
    while (true) {
      const { vaults } = await request(GRAPH_URL, gqlQueries.vaultsData, {
        chainId,
        skip,
      });

      allVaults = allVaults.concat(vaults.items);
      if (!vaults.pageInfo.hasNextPage) break;
      skip += 100;
    }
    const _pools = allVaults
      // Lagoon returns visible Closed vaults too; only list Open vaults.
      .filter((vault) => vault.state?.state === 'Open')
      .map((vault) => ({ vault, apyBase: getVaultApy(vault.state) }))
      .filter(({ apyBase }) => Number.isFinite(apyBase))
      .map(({ vault, apyBase }) => {
        return {
          pool: `lagoon-${vault.address}-${chain}`,
          chain,
          project: 'lagoon',
          symbol: vault.symbol,
          apyBase,
          tvlUsd: vault.state.totalAssetsUsd || 0,
          underlyingTokens: [vault.asset.address],
          url: `https://app.lagoon.finance/vault/${vault.chain.id}/${vault.address}`,
        };
      });
    pools = pools.concat(_pools);
  }

  return pools;
};

module.exports = {
  protocolId: '5547',
  apy,
};
