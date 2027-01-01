const sdk = require('@defillama/sdk');

const utils = require('../utils');

const { farmAbi, pairAbi } = require('./abi');
const { vstFraxStaking } = require('./vstFraxStaking');

const FRAXSWAP_POOLS_URL = 'https://api.frax.finance/v2/fraxswap/pools';
const STAKING_URL = 'https://api.frax.finance/v1/pools';

const STAKING_CONTRACTS = {
  'Fraxswap FRAX/FPIS': '0x9bDBe31bB011D99c55b17455ACBe71814065E718',
  'Fraxswap FRAX/FXS': '0x06b7C6E8d22ecE102fb282C41075Bcc968b6E046',
  'Fraxswap FRAX/IQ': '0x5e15E40A3AA06bECA711EdE9F3F76E1d80C34490',
  'Fraxswap FRAX/IQ V2': '0xBF33B67F243a4DAbED494Ff5840f113B2E202a0d',
  'Fraxswap FRAX/IQ V3': '0x35678017e1D252dA1CdD6745b147E3e75d1f9C27',
  'Fraxswap FRAX/pitchFXS': '0x9E66E7811fEacf5402B65021475d1A293f7ea797',
  'Fraxswap FRAX/pitchFXS V2': '0x899Aa575E0e46344D18471f69337663C48b76e35',
  'Fraxswap FRAX/pitchFXS V3': '0x24C66Ba25ca2A53bB97B452B9F45DD075b07Cf55',
  'Fraxswap FRAX/SYN': '0xE8453a2e8E97cba69365A1d727Fde3768b18d814',
};

// sfrxUSD is a LayerZero OFT on every chain except Ethereum, where it is the ERC-4626 vault.
// All deployments share the vault's exchange rate and yield.
const SFRXUSD_TOKENS = {
  ethereum: '0xcf62F905562626CfcDD2261162a51fd02Fc9c5b6',
  fraxtal: '0xfc00000000000000000000000000000000000008',
  celo: '0x00000000fD8C4B8A413A06821456801295921a71',
  katana: '0x5Bff88cA1442c2496f7E475E9e7786383Bc070c0',
  polygon: '0x5Bff88cA1442c2496f7E475E9e7786383Bc070c0',
  sonic: '0x5Bff88cA1442c2496f7E475E9e7786383Bc070c0',
  base: '0x91A3f8a8d7a881fBDfcfEcd7A2Dc92a46DCfa14e',
  sei: '0x5Bff88cA1442c2496f7E475E9e7786383Bc070c0',
  arbitrum: '0x5Bff88cA1442c2496f7E475E9e7786383Bc070c0',
  optimism: '0x5Bff88cA1442c2496f7E475E9e7786383Bc070c0',
  bsc: '0x5Bff88cA1442c2496f7E475E9e7786383Bc070c0',
  avax: '0x5Bff88cA1442c2496f7E475E9e7786383Bc070c0',
  stable: '0x5Bff88cA1442c2496f7E475E9e7786383Bc070c0',
  linea: '0x592A48c0FB9c7f8BF1701cB0136b90DEa2A5B7B6',
  ink: '0x5Bff88cA1442c2496f7E475E9e7786383Bc070c0',
};
// Supply that is not held by users: unissued sfrxUSD in the Comptroller (same address on
// every chain), the Fraxtal mint-redeemer's inventory, and shares locked in the Fraxtal L1
// bridge on Ethereum (already counted in Fraxtal's supply).
const SFRXUSD_COMPTROLLER = '0x4b45D73b83686e69d08E61105FdB7F7b51f41Bc1';
const SFRXUSD_EXCLUDED_HOLDERS = {
  ethereum: [SFRXUSD_COMPTROLLER, '0x34C0bD5877A5Ee7099D0f5688D65F4bB9158BDE2'],
  fraxtal: [SFRXUSD_COMPTROLLER, '0xBFc4D34Db83553725eC6c768da71D2D9c1456B55'],
};
// Protocol-owned (AMO) sfrxUSD in Curve pools on Ethereum: [curve pool, LP holder, sfrxUSD index]
const SFRXUSD_AMO_LPS = [
  // frxUSD/sfrxUSD, staked in Convex
  [
    '0xf292eb6c5dcb693eaaf392d0562a01c3710e5978',
    '0x206689DaEDd00c82870D616c2e49b9d601A3d292',
    0,
  ],
  // reUSD/sfrxUSD, staked in Convex
  [
    '0xed785af60bed688baa8990cd5c4166221599a441',
    '0x18574c2047A2D4786567A2C31B4f25Ae291ed6bF',
    1,
  ],
  // sfrxUSD/scrvUSD, held directly
  [
    '0x15e4ff94B70a8F146b4e4aFD069014d126035752',
    '0x15e4ff94B70a8F146b4e4aFD069014d126035752',
    0,
  ],
];

const call = async (chain, target, abi, params) =>
  Number((await sdk.api.abi.call({ chain, target, abi, params })).output);

const sfrxusdUserShares = async (chain) => {
  const token = SFRXUSD_TOKENS[chain];
  const excluded = SFRXUSD_EXCLUDED_HOLDERS[chain] || [SFRXUSD_COMPTROLLER];
  const [supply, ...held] = await Promise.all([
    call(chain, token, 'erc20:totalSupply'),
    ...excluded.map((h) => call(chain, token, 'erc20:balanceOf', [h])),
  ]);
  let shares = supply - held.reduce((a, b) => a + b, 0);

  if (chain === 'ethereum') {
    const amo = await Promise.all(
      SFRXUSD_AMO_LPS.map(async ([pool, holder, i]) => {
        const [lpHeld, lpSupply, poolBalance] = await Promise.all([
          call(chain, holder, 'erc20:balanceOf', [SFRXUSD_COMPTROLLER]),
          call(chain, pool, 'erc20:totalSupply'),
          call(
            chain,
            pool,
            'function balances(uint256) view returns (uint256)',
            [i]
          ),
        ]);
        return lpSupply ? (poolBalance * lpHeld) / lpSupply : 0;
      })
    );
    shares -= amo.reduce((a, b) => a + b, 0);
  }
  return shares / 1e18;
};

const getSfrxusdPools = async (apyBase) => {
  const pricePerShare =
    (await call(
      'ethereum',
      SFRXUSD_TOKENS.ethereum,
      'function convertToAssets(uint256) view returns (uint256)',
      ['1000000000000000000']
    )) / 1e18;

  const ethereumTvlUsd = (await sfrxusdUserShares('ethereum')) * pricePerShare;

  const remote = await Promise.all(
    Object.entries(SFRXUSD_TOKENS)
      .filter(([chain]) => chain !== 'ethereum')
      .map(async ([chain, token]) => {
        try {
          return {
            pool: `${token}-${chain}`.toLowerCase(),
            chain: utils.formatChain(chain),
            project: 'frax',
            symbol: 'sfrxUSD',
            tvlUsd: (await sfrxusdUserShares(chain)) * pricePerShare,
            apyBase,
            pricePerShare,
            underlyingTokens: [token],
            token,
          };
        } catch (e) {
          return null;
        }
      })
  );

  return { ethereumTvlUsd, pricePerShare, remote };
};

const SFRAX = '0xA663B02CF0a4b149d2aD41910CB81e23e1c41c32';

const apy = async (timestamp) => {
  // sFRAX rewards stream in 7-day cycles, and the share price is flat from the
  // end of a cycle until the next sync. A 1-day window gives 0 on those days.
  const [sfrax, { apyBase: sfraxApyBase }] = await Promise.all([
    utils.getERC4626Info(SFRAX, 'ethereum', timestamp),
    utils.getRateGrowth({
      chain: 'ethereum',
      target: SFRAX,
      abi: 'function convertToAssets(uint256) view returns (uint256)',
      params: ['1000000000000000000'],
    }),
  ]);
  const { tvl: sfraxTvl, ...restSfrax } = sfrax;
  const sfraxvault = {
    ...restSfrax,
    apyBase: sfraxApyBase,
    project: 'frax',
    symbol: `sFRAX`,
    tvlUsd: sfraxTvl / 1e18,
    underlyingTokens: ['0x853d955acef822db058eb8505911ed77f175b99e'],
  };

  const sfrxusd = await utils.getERC4626Info(
    '0xcf62F905562626CfcDD2261162a51fd02Fc9c5b6',
    'ethereum',
    timestamp
  );
  const { tvl: sfrxusdTVL, ...restSfrxusd } = sfrxusd;
  const sfrxusdPools = await getSfrxusdPools(sfrxusd.apyBase);
  const sfrxusdvault = {
    ...restSfrxusd,
    project: 'frax',
    symbol: `sfrxUSD`,
    tvlUsd: sfrxusdPools.ethereumTvlUsd,
    underlyingTokens: ['0xCAcd6fd266aF91b8AeD52aCCc382b4e165586E29'],
    token: SFRXUSD_TOKENS.ethereum,
    pricePerShare: sfrxusdPools.pricePerShare,
    isIntrinsicSource: true,
  };

  const { pools: fxswapData } = await utils.getData(FRAXSWAP_POOLS_URL);
  const stakingData = await utils
    .getData(STAKING_URL)
    .then((data) => data.filter((el) => el.platform === 'frax'));

  const [underlyingContracts, rewardTokens] = await Promise.all(
    ['stakingToken', 'getAllRewardTokens'].map(
      async (method) =>
        await Promise.all(
          Object.values(STAKING_CONTRACTS).map(
            async (contract) =>
              (
                await sdk.api.abi.call({
                  target: contract,
                  chain: 'ethereum',
                  abi: farmAbi.find(({ name }) => name === method),
                })
              ).output
          )
        )
    )
  );
  const [underlyingTokens0, underlyingTokens1] = await Promise.all(
    ['token0', 'token1'].map((method) =>
      utils.makeMulticall(
        pairAbi.find(({ name }) => name === method),
        underlyingContracts,
        'ethereum'
      )
    )
  );
  const stakingRes = Object.entries(STAKING_CONTRACTS).map(([name, lp], i) => {
    const data = stakingData.find(({ identifier }) => identifier === name);
    if (!data) return;

    return {
      pool: lp,
      project: 'frax',
      chain: 'ethereum',
      symbol: data.pool_tokens.join('-'),
      tvlUsd: data.liquidity_locked,
      apyReward: data.apy,
      underlyingTokens: [underlyingTokens0[i], underlyingTokens1[i]],
      rewardTokens: rewardTokens[i],
    };
  });

  const fraxSwapRes = fxswapData.map((pool) => {
    return {
      pool: pool.poolAddress,
      project: 'frax',
      chain: utils.formatChain(pool.chain),
      symbol: `${pool.token0Symbol}-${pool.token1Symbol}`,
      tvlUsd: pool.tvl || 0,
      apyBase: (((pool.fees7D / 7) * 365) / (pool.tvl || 1)) * 100,
      underlyingTokens: [pool.token0Address, pool.token1Address],
    };
  });

  const vstFraxStakingRes = await vstFraxStaking();

  return fraxSwapRes
    .concat(stakingRes)
    .concat(vstFraxStakingRes)
    .concat([sfraxvault])
    .concat([sfrxusdvault])
    .concat(sfrxusdPools.remote)
    .filter(Boolean);
};

module.exports = {
  protocolId: '359',
  timetravel: false,
  apy,
  url: 'https://app.frax.finance/staking/overview',
};
