import * as sdk from '@defillama/sdk';
import axios from 'axios';
import { ethers } from 'ethers';

import { getMerklRewardsForChain } from '../merkl/merkl-by-identifier.js';
import utils from '../utils.js';

const VAULT_LIST_URL =
  'https://api.augustdigital.io/api/v1/tokenized_vault?status=active&load_subaccounts=false&load_snapshots=false';

// Upshift V2 vaults that Yields lists under a curator (different adapter). These must be excluded from this adapter to
// avoid doublecounting yields. Remove an entry here if its curator adapter drops it, or the vault won't be listed at all.
const VAULTS_LISTED_BY_CURATORS = new Set(
  [
    '0x74aD2F789Ed583DBd141bbdafC673fE1F033718b', // sentora-curator (Sentora USD)
    '0xd000E6BcAd5457E8F4de67eDdeFe50BCC4B3d743', // sentora-curator (Sentora PRIME)
    '0xD0271E199f886Ff943859579465498B18eCF1E9d', // sentora-curator (Sentora ETH)
    '0x3cC0D33B1AEac3d23eA89214b3AC5B4607032167', // sentora-curator (Sentora BTC)
    '0xcfe06d2499aE635830D11859941e76354D5717CC', // coinmerce-capital (Coinmerce Capital USDC)
  ].map((a) => a.toLowerCase())
);

const LOOKBACK_DAYS = 30; // Operators only post new share prices every few days, so a shorter window would make the APY jump
const SECONDS_PER_DAY = 86_400;

interface UpshiftApiVault {
  address: string;
  chain: number;
  vault_name: string;
  internal_type: string | null;
  is_visible: boolean;
  withdrawal_only: boolean | null;
  underlying_vault_address: string | null;
}

const getChainName = (chainId: number) => {
  return Object.entries(sdk.providerListJSON).find(
    ([, chain]) => chain.chainId === chainId
  )?.[0];
};

// https://docs.upshift.finance/vault-architecture/multi-asset-vault
const isCandidateV2Vault = (vault: UpshiftApiVault) => {
  return (
    vault.internal_type === 'multiAssetVault' &&
    vault.is_visible &&
    !vault.withdrawal_only &&
    !vault.underlying_vault_address && // wrappers deposit into another Upshift vault
    !VAULTS_LISTED_BY_CURATORS.has(vault.address.toLowerCase()) &&
    getChainName(vault.chain) !== undefined
  );
};

const getVaultsByChain = async () => {
  const { data: vaults } = await axios.get<UpshiftApiVault[]>(VAULT_LIST_URL, {
    timeout: 30_000,
  });
  return vaults.filter(isCandidateV2Vault).reduce((vaultsByChain, vault) => {
    const chain = getChainName(vault.chain);
    if (!vaultsByChain[chain]) vaultsByChain[chain] = [];
    vaultsByChain[chain].push(vault);
    return vaultsByChain;
  }, {} as Record<string, UpshiftApiVault[]>);
};

const getChainPools = async (chain: string, vaults: UpshiftApiVault[]) => {
  const addresses = vaults.map((vault) =>
    ethers.utils.getAddress(vault.address)
  );

  const [prevBlock] = await utils.getBlocksByTime(
    [Math.floor(Date.now() / 1000) - LOOKBACK_DAYS * SECONDS_PER_DAY],
    chain
  );

  const api = new sdk.ChainApi({ chain });
  const prevBlockApi = new sdk.ChainApi({ chain, block: prevBlock });

  const callParams = { calls: addresses, permitFailure: true };
  const [
    assets,
    lpTokenAddresses,
    totalAssets,
    sharePrices,
    prevSharePrices,
    sendersWhitelistAddresses,
    depositsPaused,
  ] = await Promise.all([
    api.multiCall({ ...callParams, abi: 'address:asset' }),
    api.multiCall({ ...callParams, abi: 'address:lpTokenAddress' }),
    api.multiCall({ ...callParams, abi: 'uint256:getTotalAssets' }),
    api.multiCall({ ...callParams, abi: 'uint256:getSharePrice' }),
    prevBlockApi.multiCall({ ...callParams, abi: 'uint256:getSharePrice' }),
    api.multiCall({ ...callParams, abi: 'address:sendersWhitelistAddress' }),
    api.multiCall({ ...callParams, abi: 'bool:depositsPaused' }),
  ]);

  const tokenCalls = {
    calls: assets.map((target) => ({ target })),
    permitFailure: true,
  };
  const [symbols, decimals, { pricesByAddress }, merklRewards] =
    await Promise.all([
      api.multiCall({ ...tokenCalls, abi: 'erc20:symbol' }),
      api.multiCall({ ...tokenCalls, abi: 'erc20:decimals' }),
      utils.getPrices(assets, chain) as Promise<{
        pricesByAddress: Record<string, number>;
      }>,
      getMerklRewardsForChain(lpTokenAddresses.filter(Boolean), chain),
    ]);

  return vaults.flatMap((vault, i) => {
    if (sendersWhitelistAddresses[i] !== ethers.constants.AddressZero) {
      // Skip vaults that don't allow public deposits (has a deposit whitelist)
      return [];
    }

    const asset = assets[i];
    const oneUnderlyingToken = 10 ** Number(decimals[i]);
    const sharePrice = Number(sharePrices[i]);
    const prevSharePrice = Number(prevSharePrices[i]);
    if (!sharePrice || !prevSharePrice || !symbols[i] || decimals[i] === null) {
      console.log(
        `upshift: Skipping ${vault.vault_name} on ${chain}, missing token details or ${LOOKBACK_DAYS}d share price`
      );
      return [];
    }

    return {
      pool: `${addresses[i]}-${utils.formatChain(chain)}`,
      chain: utils.formatChain(chain),
      project: 'upshift',
      symbol: symbols[i],
      poolMeta: vault.vault_name,
      tvlUsd:
        (Number(totalAssets[i]) / oneUnderlyingToken) *
        pricesByAddress[asset?.toLowerCase()],
      apyBase:
        ((sharePrice / prevSharePrice) ** (365 / LOOKBACK_DAYS) - 1) * 100,
      ...merklRewards[lpTokenAddresses[i]?.toLowerCase()],
      pricePerShare: sharePrice / oneUnderlyingToken,
      underlyingTokens: [asset],
      token: lpTokenAddresses[i],
      url: `https://app.upshift.finance/pools/${vault.chain}/${addresses[i]}`,
      frozen: depositsPaused[i] === true,
    };
  });
};

export const getV2VaultPools = async () => {
  const vaultsByChain = await getVaultsByChain();
  const poolsByChain = await Promise.all(
    Object.entries(vaultsByChain).map(([chain, vaults]) =>
      getChainPools(chain, vaults).catch((e) => {
        console.log(
          `upshift: Could not get V2 vaults on ${chain}: ${e.message}`
        );
        return [];
      })
    )
  );
  return poolsByChain.flat().filter(utils.keepFinite);
};
