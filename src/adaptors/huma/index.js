const sdk = require('@defillama/sdk');
const utils = require('../utils');

const HUMA_PROGRAM = 'HumaXepHnjaRCpjYTokxY4UtaJcmx41prQ8cxGmFC5fn';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
// Huma 2.0 Genesis pool (PoolConfig 28hFhD21Nka3stL27a8zZ4nRLgaDVxRYwJgeEVgeakzS): its PoolState PDA and Classic mode
const POOL_STATE = 'iFgP2EbzHUZzMjqbjaagJQ8zmn6as3Hw95aVUKm67od';
const CLASSIC_MODE = '3FhoMDyKzQqxtGxnz9DfysfoGQKvgDnSFjoDGgguDCQN';
const PST = '59obFNBzyTBGowrkif5uK7ojS58vsuWz3ZCvg6tfZAGw'; // Classic mode's mint, the mode_mint PDA of CLASSIC_MODE
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
// Chainlink CCIP lock-release pool's PST account: PST bridged to EVM chains stays locked here
const CCIP_LOCKED_PST = 'zAFghxDGDHGkkmVsHfxPXWJ526ysCmCJM1P5qVGdatY';
// PST on EVM chains, with that chain's USDC as the underlying
const BRIDGED_PST = {
  ethereum: {
    token: '0x22aE3D9a738471f405169Af055d31c687087d4c7',
    usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  },
  arc: {
    token: '0xa6Db07ebF438d91Aa653746fc05523e435645525',
    usdc: '0x3600000000000000000000000000000000000000',
  },
};

// Anchor discriminators from the program's on-chain IDL
const DISC = {
  poolState: Buffer.from([247, 237, 227, 245, 215, 195, 222, 70]),
  modeConfig: Buffer.from([249, 180, 144, 225, 126, 159, 202, 209]),
};
const POOL_STATUS_ON = 1;
const MODE_STATE_SIZE = 16 * 3 + 8 + 160; // assets, losses, cumulative_yields (u128), assets_refreshed_at (u64), padding

const readU128 = (data, offset) =>
  data.readBigUInt64LE(offset) + (data.readBigUInt64LE(offset + 8) << 64n);

const getAccount = async (address, owner, discriminator) => {
  const account = await utils.getSolanaAccount(address);
  if (!account || account.owner !== owner)
    throw new Error(`huma: unexpected account ${address}`);
  if (discriminator && !account.data.subarray(0, 8).equals(discriminator))
    throw new Error(`huma: unexpected account type ${address}`);
  return account.data;
};

// PoolState: disc, bump u8, status u8, disbursement_reserve u128, mode_states Vec<ModeState>, mode_config_keys Vec<Pubkey>
const decodePoolState = (data) => {
  const status = data[9];
  let offset = 26;
  const count = data.readUInt32LE(offset);
  offset += 4;
  const assets = [];
  for (let i = 0; i < count; i++) {
    assets.push(readU128(data, offset));
    offset += MODE_STATE_SIZE;
  }
  const keyCount = data.readUInt32LE(offset);
  offset += 4;
  const keys = [];
  for (let i = 0; i < keyCount; i++) {
    keys.push(utils.toBase58(data.subarray(offset, offset + 32)));
    offset += 32;
  }
  return { status, assets, keys };
};

// ModeConfig: disc, bump u8, mint_bump u8, id Pubkey, name String, target_apy_bps u16, periodic_apy_bps f64
const decodeModeConfig = (data) => {
  const nameLength = data.readUInt32LE(42);
  const offset = 46 + nameLength;
  return {
    targetApyBps: data.readUInt16LE(offset),
    periodicApyBps: data.readDoubleLE(offset + 2),
  };
};

const apy = async () => {
  const [poolStateData, modeData, mintData, lockedData] = await Promise.all([
    getAccount(POOL_STATE, HUMA_PROGRAM, DISC.poolState),
    getAccount(CLASSIC_MODE, HUMA_PROGRAM, DISC.modeConfig),
    getAccount(PST, TOKEN_PROGRAM),
    getAccount(CCIP_LOCKED_PST, TOKEN_PROGRAM),
  ]);

  const poolState = decodePoolState(poolStateData);
  if (poolState.status !== POOL_STATUS_ON) {
    console.log(`huma: pool status ${poolState.status}, not On; no pools`);
    return [];
  }
  const modeIndex = poolState.keys.indexOf(CLASSIC_MODE);
  if (modeIndex === -1 || modeIndex >= poolState.assets.length)
    throw new Error('huma: Classic mode not in pool');

  if (utils.toBase58(lockedData.subarray(0, 32)) !== PST)
    throw new Error('huma: CCIP account does not hold PST');
  const pstSupply = mintData.readBigUInt64LE(36);
  const pstLocked = lockedData.readBigUInt64LE(64);
  // the mode's assets (USDC) and PST must share 6 decimals for the ratio below
  if (mintData[44] !== 6 || pstSupply === 0n || pstLocked > pstSupply)
    throw new Error('huma: unexpected PST mint');
  const pricePerShare = Number(poolState.assets[modeIndex]) / Number(pstSupply);

  // the mode's assets grow at periodic_apy_bps continuously, so APY = e^rate - 1 (= target_apy_bps)
  const { periodicApyBps } = decodeModeConfig(modeData);
  const apyBase = (Math.exp(periodicApyBps / 1e4) - 1) * 100;

  // one EVM chain failing drops only its own pool
  const bridged = await Promise.all(
    Object.entries(BRIDGED_PST).map(async ([chain, { token, usdc }]) => {
      try {
        const [supply, decimals] = await Promise.all([
          sdk.api.abi.call({ target: token, abi: 'erc20:totalSupply', chain }),
          sdk.api.abi.call({ target: token, abi: 'erc20:decimals', chain }),
        ]);
        const amount = supply.output / 10 ** decimals.output;
        return { chain, token, amount, underlying: usdc };
      } catch (e) {
        console.log(`huma: skipping ${chain}: ${e.message}`);
        return null;
      }
    })
  );

  const prices = await utils.getPriceApiCoins([`solana:${USDC}`]);
  const usdcPrice = prices[`solana:${USDC}`]?.price;
  if (!usdcPrice) throw new Error('huma: no USDC price');

  const holdings = [
    {
      chain: 'solana',
      token: PST,
      amount: Number(pstSupply - pstLocked) / 1e6,
      underlying: USDC,
    },
    ...bridged,
  ];

  return holdings
    .filter((h) => h && h.amount > 0)
    .map(({ chain, token, amount, underlying }) => ({
      pool: `${token}-${chain}`.toLowerCase(),
      chain: utils.formatChain(chain),
      project: 'huma',
      symbol: 'PST',
      tvlUsd: amount * pricePerShare * usdcPrice,
      apyBase,
      pricePerShare,
      underlyingTokens: [underlying],
      token,
      poolMeta: 'Classic mode',
      url: 'https://app.huma.finance/',
      ...(chain === 'solana' && { isIntrinsicSource: true }),
    }));
};

module.exports = {
  protocolId: '7930',
  timetravel: false,
  apy,
  url: 'https://app.huma.finance/',
};
