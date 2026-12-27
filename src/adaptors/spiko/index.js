const sdk = require('@defillama/sdk');
const utils = require('../utils');

const project = 'spiko';

// Each fund publishes its NAV per share through its own Chainlink-style feed
// (6 decimals), on Ethereum unless `feedChain` says otherwise. The same share
// class is issued on every chain below, so one feed gives the fund's rate
// everywhere. The D classes have no feed: their NAV comes from Spiko's API.
const FUNDS = {
  USTBL: {
    feed: '0x477e363c51Ab0C4D13B22CD6B57D56d4a3Cb7Abe',
    name: 'US T-Bills',
    tokens: {
      ethereum: '0xe4880249745eAc5F1eD9d8F7DF844792D560e750',
      polygon: '0xe4880249745eAc5F1eD9d8F7DF844792D560e750',
      arbitrum: '0x021289588cd81dC1AC87ea91e91607eEF68303F5',
      base: '0xe4880249745eAc5F1eD9d8F7DF844792D560e750',
    },
  },
  EUTBL: {
    feed: '0xfD628af590c4150A9651C1f4ddD0b4f532B703ae',
    name: 'EU T-Bills',
    tokens: {
      ethereum: '0xa0769f7A8fC65e47dE93797b4e21C073c117Fc80',
      polygon: '0xa0769f7A8fC65e47dE93797b4e21C073c117Fc80',
      arbitrum: '0xcbeb19549054cc0a6257a77736fc78c367216ce7',
      base: '0xa0769f7A8fC65e47dE93797b4e21C073c117Fc80',
    },
  },
  SAFO: {
    feed: '0xC1E5FA6d48ba11cA163b03f2aBf843471eB7B2fB',
    name: 'Secured Assets Fund (USD)',
    tokens: {
      ethereum: '0xcbade7d9bdee88411cb6cbcbb29952b742036992',
      polygon: '0x6f64f47f95cf656f21b40e14798f6b49f80b3dc5',
      arbitrum: '0x0c709396739b9cfb72bcea6ac691ce0ddf66479c',
      base: '0x0bb754d8940e283d9ff6855ab5dafbc14165c059',
    },
  },
  eurSAFO: {
    feed: '0x799fdc55150583b5Baa0b47065E1C901862c95d5',
    name: 'Secured Assets Fund (EUR)',
    tokens: {
      ethereum: '0x0990b149e915cb08e2143a5c6f669c907eddc8b0',
      polygon: '0x272ea767712cc4839f4a27ee35eb73116158c8a2',
      arbitrum: '0x1412632f2b89e87bfa20c1318a43ced25f1d7b76',
      base: '0xd879846cbe20751bde8a9342a3cca00a3e56ca47',
    },
  },
  gbpSAFO: {
    feed: '0x835B48E97CBF727e23E7AA3bD40248818d20A2b0',
    feedChain: 'arbitrum',
    name: 'Secured Assets Fund (GBP)',
    tokens: {
      ethereum: '0xc273986a91e4bfc543610a5cb5860b7cfefb6cc0',
      polygon: '0x4fe515c67eeeadb3282780325f09bb7c244fe774',
      arbitrum: '0xbe023308ac2ef7e1c3799f4e6a3003ee6d342635',
      base: '0x2f6c0e5e06b43512706a9cdf66cd21f723fe0ec3',
    },
  },
  chfSAFO: {
    feed: '0xD1F12049cC311DfB177f168046Ed8e2bd341a7AF',
    feedChain: 'arbitrum',
    name: 'Secured Assets Fund (CHF)',
    tokens: {
      ethereum: '0x18b5c15e5196a38a162b1787875295b76e4313fb',
      polygon: '0x9de2b2dcdcf43540e47143f28484b6d15118f089',
      arbitrum: '0x97e7962bcd091e7ecfb583fc96289b1e1553ac6e',
      base: '0xd9aa2300e126869182dfb6ecf54984e4c687f36b',
    },
  },
  UKTBL: {
    feed: '0x4f33aCf823E6eEb697180d553cE0c710124C8D59',
    feedChain: 'arbitrum',
    name: 'UK T-Bills',
    tokens: {
      ethereum: '0xf695df6c0f3bb45918a7a82e83348fc59517734e',
      polygon: '0x970e2adc2fdf53aea6b5fa73ca6dc30eafedfe3d',
      arbitrum: '0x903d5990119bc799423e9c25c56518ba7dd19474',
      base: '0xa8de1f55aa0e381cb456e1dcc9ff781ea0079068',
    },
  },
  SPKCC: {
    feed: '0x3868D4e336d14D38031cf680329d31e4712e11cC',
    feedChain: 'arbitrum',
    name: 'Cash & Carry Fund (USD)',
    tokens: {
      ethereum: '0x4f33acf823e6eeb697180d553ce0c710124c8d59',
      polygon: '0x903d5990119bc799423e9c25c56518ba7dd19474',
      arbitrum: '0x99f70a0e1786402a6796c6b0aa997ef340a5c6da',
      base: '0xf695df6c0f3bb45918a7a82e83348fc59517734e',
    },
  },
  eurSPKCC: {
    feed: '0x7A16Df1C2Cd8B9EEb9ED9942c82C2e7c90Bb93Db',
    feedChain: 'arbitrum',
    name: 'Cash & Carry Fund (EUR)',
    tokens: {
      ethereum: '0x3868d4e336d14d38031cf680329d31e4712e11cc',
      polygon: '0x99f70a0e1786402a6796c6b0aa997ef340a5c6da',
      arbitrum: '0x0e389c83bc1d16d86412476f6103027555c03265',
      base: '0x4f33acf823e6eeb697180d553ce0c710124c8d59',
    },
  },
  SAFOd: {
    name: 'Secured Assets Fund (USD), D class',
    tokens: { arbitrum: '0xd7d3e185ff6fb01e984a5379d8e4af616c4aa31e' },
  },
  eurSAFOd: {
    name: 'Secured Assets Fund (EUR), D class',
    tokens: { arbitrum: '0x72f9e2dfa5eed8a6f1bf4fe1edea896849ff1e9a' },
  },
  gbpSAFOd: {
    name: 'Secured Assets Fund (GBP), D class',
    tokens: { arbitrum: '0x8713e9d0703ca1cb01fc452f2b9fef2b9bd29871' },
  },
};

const NAV_API = 'https://public-api.spiko.io/v0/net-asset-values';
const WINDOWS = [0, 7, 30]; // days ago
const DAY = 86400;

const latestRoundDataAbi =
  'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)';

// NAVs now, 7 days ago and 30 days ago, per fund with a feed on `chain`.
const feedNavs = async (chain, now) => {
  const funds = Object.entries(FUNDS).filter(
    ([, f]) => f.feed && (f.feedChain || 'ethereum') === chain
  );
  const reads = await Promise.all(
    WINDOWS.map(async (days) => {
      const block = days
        ? (await utils.getPriceApiData(`/block/${chain}/${now - DAY * days}`))
            .height
        : undefined;
      const { output } = await sdk.api.abi.multiCall({
        chain,
        abi: latestRoundDataAbi,
        calls: funds.map(([, { feed }]) => ({ target: feed })),
        block,
        permitFailure: true,
      });
      return output.map(({ output: round }) =>
        round
          ? { nav: Number(round.answer) / 1e6, at: Number(round.updatedAt) }
          : null
      );
    })
  );
  return funds.map(([symbol], i) => [symbol, reads.map((r) => r[i])]);
};

// The same three NAVs from Spiko's API, in the fund's own currency.
const apiNavs = async (symbol, now) => {
  const startDay = new Date((now - DAY * 45) * 1000).toISOString().slice(0, 10);
  const rows = (
    await utils.getData(`${NAV_API}/${symbol}?startDay=${startDay}`)
  )
    .map((r) => ({ nav: Number(r.amount.value), at: Date.parse(r.day) / 1000 }))
    .sort((a, b) => b.at - a.at);
  return [
    [symbol, WINDOWS.map((days) => rows.find((r) => r.at <= now - DAY * days))],
  ];
};

// A source that fails drops only its own funds.
const readNavs = async (now) => {
  const results = await Promise.allSettled([
    feedNavs('ethereum', now),
    feedNavs('arbitrum', now),
    ...Object.keys(FUNDS)
      .filter((symbol) => !FUNDS[symbol].feed)
      .map((symbol) => apiNavs(symbol, now)),
  ]);
  results.forEach((r) => {
    if (r.status === 'rejected')
      console.log('spiko: NAV read skipped', r.reason?.message);
  });
  return Object.fromEntries(results.flatMap((r) => r.value ?? []));
};

// Annualise over the time between the two NAV publications, not over the
// nominal window: the feeds do not publish on weekends or holidays, so a
// reading taken on a Sunday still holds Friday's NAV, and dividing by a fixed
// 30 days would overstate the rate by the missing days.
const simpleApy = (now, prior) => {
  if (!now || !prior || !prior.nav || now.at <= prior.at) return null;
  const days = (now.at - prior.at) / 86400;
  return ((now.nav - prior.nav) / prior.nav) * (365 / days) * 100;
};

const apy = async () => {
  const navs = await readNavs(Math.floor(Date.now() / 1000));

  // Every share class is priced through its Ethereum address, or its Arbitrum
  // one where that is its only chain: DefiLlama's coin price for these already
  // equals the fund NAV, converted to USD.
  const priceKey = ({ tokens }) =>
    tokens.ethereum
      ? `ethereum:${tokens.ethereum}`
      : `arbitrum:${tokens.arbitrum}`;
  const { pricesByAddress: prices } = await utils.getPrices(
    Object.values(FUNDS).map(priceKey)
  );

  const chains = [
    ...new Set(Object.values(FUNDS).flatMap((f) => Object.keys(f.tokens))),
  ];
  const supplies = {};
  await Promise.all(
    chains.map(async (chain) => {
      // Isolated per chain: an RPC outage on one chain drops only that
      // chain's pools, not every fund on every chain.
      try {
        const entries = Object.entries(FUNDS).filter(
          ([, f]) => f.tokens[chain]
        );
        const calls = entries.map(([, f]) => ({ target: f.tokens[chain] }));
        const [supplyRes, decimalsRes] = await Promise.all([
          sdk.api.abi.multiCall({
            chain,
            abi: 'erc20:totalSupply',
            calls,
            permitFailure: true,
          }),
          sdk.api.abi.multiCall({
            chain,
            abi: 'erc20:decimals',
            calls,
            permitFailure: true,
          }),
        ]);
        entries.forEach(([symbol], i) => {
          const supply = supplyRes.output[i].output;
          const decimals = decimalsRes.output[i].output;
          if (supply == null || decimals == null) return;
          supplies[`${symbol}-${chain}`] =
            Number(supply) / 10 ** Number(decimals);
        });
      } catch (e) {
        console.log(`spiko: ${chain} supply read skipped`, e.message);
      }
    })
  );

  const pools = [];
  Object.entries(FUNDS).forEach(([symbol, fund]) => {
    const [navNow, nav7d, nav30d] = navs[symbol] || [];
    const apyBase = simpleApy(navNow, nav30d);
    const apyBase7d = simpleApy(navNow, nav7d);
    const price = prices[priceKey(fund).split(':')[1].toLowerCase()];
    if (apyBase === null || !price) return;

    for (const [chain, address] of Object.entries(fund.tokens)) {
      const supply = supplies[`${symbol}-${chain}`];
      if (supply === undefined) continue;
      pools.push({
        pool: `${address}-${chain}`.toLowerCase(),
        chain: utils.formatChain(chain),
        project,
        symbol,
        poolMeta: fund.name,
        tvlUsd: supply * price,
        apyBase,
        apyBase7d,
        // NAV per share in the fund's own currency, such as USD for USTBL and
        // EUR for EUTBL.
        pricePerShare: navNow.nav,
        underlyingTokens: [address],
        url: 'https://www.spiko.io',
      });
    }
  });

  return pools.filter((p) => p.tvlUsd > 0 && utils.keepFinite(p));
};

module.exports = {
  protocolId: '4980',
  timetravel: false,
  apy,
  url: 'https://www.spiko.io',
};
