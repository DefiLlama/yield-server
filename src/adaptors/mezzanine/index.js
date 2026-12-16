const sdk = require('@defillama/sdk');
const utils = require('../utils');

const CHAIN = 'ethereum';
const VAULTS = [
  '0xbb03549117e38103589774ae1d6338d1b237ffa2',
  '0x0c823d8074b3c5b1bf39a49007c6459ff2b5f24e',
];
const WINDOW_DAYS = 7;
const MZ_DECIMALS = 1e18;
// Launch incentives: mzUSD the curator sends straight to the tranches, outside the epoch stream
const INCENTIVE_SENDERS = {
  '0x0c823d8074b3c5b1bf39a49007c6459ff2b5f24e':
    '0xb65326a58f801f1de0305efe7108393ba6d033aa',
};
const TRANSFER_EVENT =
  'event Transfer(address indexed from, address indexed to, uint256 value)';
const TRANSFER_TOPIC =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

// Share-price growth each tranche got from incentive transfers: each adds amount / totalAssets before it
const incentiveGrowth = async (vault, mzUsd, live, fromBlock, toBlock) => {
  const sender = INCENTIVE_SENDERS[vault];
  if (!sender) return [];
  const logs = await sdk.getEventLogs({
    chain: CHAIN,
    target: mzUsd,
    eventAbi: TRANSFER_EVENT,
    topics: [TRANSFER_TOPIC, `0x${sender.slice(2).padStart(64, '0')}`],
    fromBlock,
    toBlock,
    onlyArgs: false,
    skipCache: true,
  });
  const transfers = [
    ...new Map(
      logs.map((log) => [
        `${log.transactionHash}-${log.logIndex ?? log.index}`,
        log,
      ])
    ).values(),
  ];

  const assetsBefore = {};
  const transferBlocks = [...new Set(transfers.map((t) => t.blockNumber))];
  for (let i = 0; i < transferBlocks.length; i += 20) {
    await Promise.all(
      transferBlocks.slice(i, i + 20).map(async (block) => {
        const { output } = await sdk.api.abi.multiCall({
          abi: 'uint256:totalAssets',
          calls: live.map((target) => ({ target })),
          chain: CHAIN,
          block: block - 1,
        });
        assetsBefore[block] = output.map((o) => Number(o.output));
      })
    );
  }

  const growth = live.map(() => 0);
  for (const transfer of transfers) {
    const i = live.findIndex(
      (tranche) => tranche.toLowerCase() === transfer.args.to.toLowerCase()
    );
    const assets = assetsBefore[transfer.blockNumber][i];
    if (i < 0 || !(assets > 0)) continue;
    growth[i] += Number(transfer.args.value) / assets;
  }
  return growth;
};

const vaultPools = async (api, api7d, [fromBlock, toBlock], vault) => {
  const [depositAsset, [tranches, , enabled]] = await Promise.all([
    api.call({ target: vault, abi: 'address:usdc' }),
    api.call({
      target: vault,
      abi: 'function getTranches(uint256 start, uint256 count) view returns (address[], uint16[], bool[])',
      params: [0, 100],
    }),
  ]);
  const live = tranches.filter((_, i) => enabled[i]);
  const read = (abi) => api.multiCall({ abi, calls: live });
  const mzUsd = await api.call({ target: live[0], abi: 'address:asset' });

  const [
    symbols,
    names,
    totalAssets,
    pricePerShare,
    pricePerShare7d,
    exitEpochs,
    prices,
  ] = await Promise.all([
    read('string:symbol'),
    read('string:name'),
    read('uint256:totalAssets'),
    read('uint256:pricePerShare'),
    api7d.multiCall({
      abi: 'uint256:pricePerShare',
      calls: live,
      permitFailure: true,
    }),
    read('uint256:unstakeDelayEpochs'),
    utils.getPriceApiCoins([`${CHAIN}:${depositAsset.toLowerCase()}`]),
  ]);
  const incentive = await incentiveGrowth(
    vault,
    mzUsd,
    live,
    fromBlock,
    toBlock
  ).catch((e) => {
    console.error(`mezzanine: incentives of ${vault} failed: ${e.message}`);
    return [];
  });
  const price = prices[`${CHAIN}:${depositAsset.toLowerCase()}`]?.price;
  if (!price) {
    console.error(
      `mezzanine: no price for deposit asset ${depositAsset} of ${vault}`
    );
    return [];
  }

  return live.map((tranche, i) => {
    const assets = Number(totalAssets[i]);
    const growth = pricePerShare7d[i]
      ? pricePerShare[i] / pricePerShare7d[i] - 1
      : undefined;
    const apy = ((1 + growth) ** (365 / WINDOW_DAYS) - 1) * 100;
    const rewardShare =
      growth > 0 ? Math.min(1, (incentive[i] || 0) / growth) : 0;
    const apyReward = apy * rewardShare;

    return {
      pool: `${tranche}-${CHAIN}`.toLowerCase(),
      chain: utils.formatChain(CHAIN),
      project: 'mezzanine',
      symbol: symbols[i],
      tvlUsd: (assets / MZ_DECIMALS) * price,
      apyBase: apy - apyReward,
      ...(apyReward > 0 && { apyReward, rewardTokens: [mzUsd] }),
      underlyingTokens: [depositAsset],
      token: tranche,
      pricePerShare: Number(pricePerShare[i]) / MZ_DECIMALS,
      poolMeta: `${names[i]}, ${exitEpochs[i]}-epoch withdrawal`,
      url: `https://app.mezz.finance/vaults/${vault}`,
    };
  });
};

const apy = async () => {
  const api = new sdk.ChainApi({ chain: CHAIN });
  const now = Math.floor(Date.now() / 1000) - 60;
  const blocks = await utils.getBlocksByTime(
    [now - WINDOW_DAYS * 86400, now],
    CHAIN
  );
  const api7d = new sdk.ChainApi({ chain: CHAIN, block: blocks[0] });
  const pools = await Promise.all(
    VAULTS.map((vault) =>
      vaultPools(api, api7d, blocks, vault).catch((e) => {
        console.error(`mezzanine: vault ${vault} failed: ${e.message}`);
        return [];
      })
    )
  );
  return pools.flat().filter(utils.keepFinite);
};

module.exports = {
  protocolId: '9245',
  timetravel: false,
  apy,
  url: 'https://app.mezz.finance',
};
