const axios = require('axios');
const { ethers } = require('ethers');
const sdk = require('@defillama/sdk');
const utils = require('./utils');

// Yield of a fund that keeps its share price at 1 and pays income as new
// tokens: what a holder received over the balance it was paid on, as a simple
// yearly rate, the way issuers quote their 7 day yield.
//
// A mint for a subscription goes out the same way as income on most of these
// tokens. Income is the one amount every holder gets in the same proportion,
// so a payout counts once enough holders show the same rate. Until then the last
// confirmed one stands.

const CHAIN = 'ethereum';
const DAY = 86400;
// The widest range that several public RPCs answer.
const LOG_BLOCK_RANGE = 10000;
const LOG_TIMEOUT_MS = 10000;
const READERS_PER_RPC = 2;
// In a row, for an RPC that never answered and for one that did.
const MAX_FAILURES = 3;
const MAX_FAILURES_AFTER_ANSWER = 15;
const FAILURE_PAUSE_MS = 2000;
const SLOW_READ_MS = 3000;
const MAX_READS = 5;
const MAX_BLOCK_AGE = 600;
const BLOCKS_BEHIND = 5;
const YEAR = 365;
const ZERO = '0x0000000000000000000000000000000000000000';
const TRANSFER =
  'event Transfer(address indexed from, address indexed to, uint256 value)';
const DIVIDEND =
  'event DividendDistributed(address indexed account, uint256 indexed date, int256 rate, uint256 price, uint256 shares, uint256 cashAmount, uint256 basis, bool isNegativeYield)';

// A receipt outside these yearly rates is not income.
const MIN_YEARLY_RATE = 0.0025;
const MAX_YEARLY_RATE = 0.1;
// Days of income one payout can hold for a business day payer: a long weekend.
const MAX_PAYOUT_DAYS = 5;
const SAME_RATE = 0.02;
// No payout is this large a part of a balance, so a bigger change is a trade.
const TRADE_SHARE = 0.01;
// How far a week may be from the month's middle week. A fund with one holder has
// nobody to confirm a payout, only its own past.
const MAX_WEEK_DRIFT = 0.25;
// Three weeks, the longest window, plus the payouts around it.
const DAILY_LOOKBACK_DAYS = 32;
const MAX_PAYOUT_AGE_DAYS = 7;
// Months read before this one. The oldest only dates the payout after it, since the
// balances it was earned on are from before.
const MONTHS_BACK = 3;

const dayOf = (timestamp) => Math.floor(timestamp / DAY);
const monthStart = (timestamp, offset) => {
  const date = new Date(timestamp * 1000);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1) / 1000;
};

// Before its first read the sdk asks every RPC of a chain for its block and waits
// for all of them, so one that hangs costs 36 seconds. It does so only when it sets
// the chain up. In production the check stays, since the adapters that run after this
// one in the same Lambda share the RPC list it cleans.
const setUpWithoutCheck = (chains) => {
  if (process.env.ETHEREUM_RPC) return;
  const previous = process.env.SKIP_RPC_CHECK;
  process.env.SKIP_RPC_CHECK = 'true';
  chains.forEach((chain) => sdk.getProvider(chain));
  if (previous === undefined) delete process.env.SKIP_RPC_CHECK;
  else process.env.SKIP_RPC_CHECK = previous;
};

// A public RPC can hang, and the sdk waits 30 seconds for it. A slow read is started
// again beside the first one, on other RPCs, and the first answer counts.
const readSoon = async (read) => {
  const reads = [];
  while (reads.length < MAX_READS) {
    reads.push(read());
    let timer;
    const answer = await Promise.race([
      Promise.any(reads).then(
        (value) => ({ value }),
        () => null
      ),
      new Promise((resolve) => {
        timer = setTimeout(resolve, SLOW_READ_MS, null);
      }),
    ]);
    clearTimeout(timer);
    if (answer) return answer.value;
  }
  return Promise.any(reads).catch(({ errors }) => {
    throw errors[0];
  });
};

// The block API can take 40 seconds for a block this new, so an RPC is asked. A few
// blocks back, since an RPC that is slightly behind leaves out the newest logs.
const getLatestBlock = () =>
  readSoon(async () => {
    const { number, timestamp } = await sdk
      .getProvider(CHAIN)
      .getBlock('latest');
    if (Date.now() / 1000 - timestamp > MAX_BLOCK_AGE)
      throw new Error('the RPC is behind');
    return number - BLOCKS_BEHIND;
  });

const getBlocksAt = async (times) => {
  const blocks = times.map((time) =>
    readSoon(() => utils.getBlocksByTime([time], CHAIN))
  );
  return (await Promise.all(blocks)).flat();
};

// Every RPC takes the next open part, so the fast ones read most of them. A part is
// done when two operators gave the same logs, since an RPC that is behind or has lost
// old blocks can leave logs out without an error. An RPC that fails pauses, since most
// have a rate limit, and leaves when it keeps failing. Once each part is with somebody,
// the ones still open are asked for again, so a slow RPC holds nobody up.
// rpcs: { url, operator }
const readParts = (parts, rpcs, read) =>
  new Promise((resolve, reject) => {
    const open = new Set(
      parts.map((part) => ({ part, timesAsked: 0, answers: new Map() }))
    );
    const logs = [];
    const work = async ({ url, operator }) => {
      let failures = 0;
      let maxFailures = MAX_FAILURES;
      while (failures < maxFailures) {
        const unread = [...open].filter((p) => !p.answers.has(operator));
        if (!unread.length) break;
        const next = unread.reduce((a, b) =>
          b.timesAsked < a.timesAsked ? b : a
        );
        next.timesAsked++;
        try {
          const found = await read(url, next.part);
          failures = 0;
          maxFailures = MAX_FAILURES_AFTER_ANSWER;
          next.answers.delete(operator);
          const answer = JSON.stringify(found);
          const isConfirmed = [...next.answers.values()].includes(answer);
          next.answers.set(operator, answer);
          if (isConfirmed && open.delete(next)) logs.push(...found);
        } catch {
          failures++;
          await new Promise((done) => setTimeout(done, FAILURE_PAUSE_MS));
        }
      }
      if (!open.size) resolve(logs);
    };
    Promise.all(rpcs.map(work)).then(() =>
      reject(new Error('no two RPC operators gave the same logs'))
    );
  });

// The sdk asks up to seven RPCs one after the other, 30 seconds each, and most
// public ones refuse a range this wide or hang. So they are asked side by side.
const getRpcLogs = async ({ target, eventAbi, fromBlock, toBlock }) => {
  const abi = new ethers.utils.Interface([eventAbi]);
  const topics = [abi.getEventTopic(Object.keys(abi.events)[0])];
  const { archivalRPCs, rpcs } = sdk.getProvider(CHAIN);
  const urls = [...new Set([...archivalRPCs, ...rpcs].map(({ url }) => url))];
  // One operator can have several urls: rpc.mevblocker.io has four.
  const readers = urls.map((url) => ({
    url,
    operator: new URL(url).hostname.split('.').slice(-2).join('.'),
  }));
  const parts = [];
  for (let from = fromBlock; from <= toBlock; from += LOG_BLOCK_RANGE)
    parts.push([from, Math.min(from + LOG_BLOCK_RANGE - 1, toBlock)]);

  const done = new AbortController();
  const read = async (url, range) => {
    const [from, to] = range.map((block) => `0x${block.toString(16)}`);
    const { data } = await axios.post(
      url,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_getLogs',
        params: [{ address: target, topics, fromBlock: from, toBlock: to }],
      },
      // axios' own timeout does not end an answer that keeps trickling in
      {
        signal: AbortSignal.any([
          done.signal,
          AbortSignal.timeout(LOG_TIMEOUT_MS),
        ]),
      }
    );
    return data.result.map((log) => ({
      blockNumber: Number(log.blockNumber),
      logIndex: Number(log.logIndex),
      args: abi.parseLog(log).args,
    }));
  };
  try {
    return await readParts(
      parts,
      readers.flatMap((reader) => Array(READERS_PER_RPC).fill(reader)),
      read
    );
  } finally {
    done.abort();
  }
};

// The indexer takes the whole range at once. When the RPCs cannot confirm the logs,
// production asks its own RPC through the sdk, which also splits a range that is too
// wide for it. Without one the sdk would believe any public RPC, so the read fails.
const getLogs = async (options) => {
  const read = (source) =>
    sdk.getEventLogs({ chain: CHAIN, ...options, ...source });
  try {
    return await read({ onlyIndexer: true });
  } catch {
    try {
      return await getRpcLogs(options);
    } catch (error) {
      if (!process.env.ETHEREUM_RPC) throw error;
      return read({ skipIndexer: true, maxBlockRange: LOG_BLOCK_RANGE });
    }
  }
};

// Walks every transfer in time order. Returns what each period paid, as
// { holder, amount, time, before, history }, before being the balance right before
// the receipt and history the holder's { time, balance } after every change,
// balanceAt(holder, time) and supplyAt(time).
// Balances are counted back from today's, so no archive node is needed.
const replayReceipts = (
  transfers,
  balancesNow,
  payer,
  periodOf,
  supplyNow = 0n
) => {
  const opening = new Map(balancesNow);
  for (const { from, to, amount } of transfers) {
    if (opening.has(to)) opening.set(to, opening.get(to) - amount);
    if (opening.has(from)) opening.set(from, opening.get(from) + amount);
  }
  const histories = new Map(
    [...opening].map(([holder, balance]) => [
      holder,
      [{ time: -Infinity, balance }],
    ])
  );
  const balanceOf = (holder) => histories.get(holder).at(-1).balance;
  const add = (holder, amount, time) =>
    histories.get(holder)?.push({ time, balance: balanceOf(holder) + amount });

  const periods = new Map();
  for (const { from, to, amount, time } of transfers) {
    const period = periodOf(time);
    if (from === payer && to !== ZERO && period !== undefined) {
      if (!periods.has(period)) periods.set(period, []);
      periods.get(period).push({
        holder: to,
        amount,
        time,
        before: balanceOf(to),
        history: histories.get(to),
      });
    }
    add(from, -amount, time);
    add(to, amount, time);
  }
  const balanceAt = (holder, time) =>
    histories.get(holder).findLast((entry) => entry.time <= time).balance;
  const supplyAt = (time) =>
    transfers.reduce((supply, { from, to, amount, time: at }) => {
      if (at <= time) return supply;
      if (from === ZERO) return supply - amount;
      return to === ZERO ? supply + amount : supply;
    }, supplyNow);
  return { periods, balanceAt, supplyAt };
};

// The balance a holder earned on from start to end, and whether it traded then.
const heldBetween = (history, start, end) => {
  let total = 0;
  let traded = false;
  history.forEach(({ time, balance }, i) => {
    const from = Math.max(time, start);
    const to = Math.min(history[i + 1]?.time ?? Infinity, end);
    if (to > from) total += Number(balance) * (to - from);
    if (time > start && time < end) {
      const change = Number(balance - history[i - 1].balance);
      if (Math.abs(change) > TRADE_SHARE * Number(balance)) traded = true;
    }
  });
  return { base: total / (end - start), traded };
};

// receipts: { holder, amount, base, traded }, base being the balance the income
// was earned on. Groups them by rate and adds up the groups most holders are in:
// two payouts on one day, when one was late, are two groups. Returns { rate,
// holders }, or null when fewer than minHolders share the rate.
const confirmPayout = (receipts, minDays, maxDays, minHolders) => {
  let rest = receipts
    .map((r) => ({ ...r, rate: Number(r.amount) / Number(r.base) }))
    .filter(
      ({ rate }) =>
        rate >= (MIN_YEARLY_RATE / YEAR) * minDays &&
        rate <= (MAX_YEARLY_RATE / YEAR) * maxDays
    );
  const holdersOf = (list) => [...new Set(list.map((r) => r.holder))];
  const paid = holdersOf(rest).length;
  const groups = [];
  while (rest.length) {
    // A holder that did not trade shows the rate itself, and the largest one
    // with the smallest rounding error.
    const { rate } = rest.reduce((a, b) => {
      if (!a.traded !== !b.traded) return a.traded ? b : a;
      return b.base > a.base ? b : a;
    });
    const isSame = (r) => Math.abs(r.rate / rate - 1) < SAME_RATE;
    const holders = holdersOf(rest.filter(isSame));
    if (holders.length * 2 > paid) groups.push({ rate, holders });
    rest = rest.filter((r) => !isSame(r));
  }
  // Nobody confirms which of a lone holder's two receipts was a purchase.
  if (!groups.length || (paid === 1 && groups.length > 1)) return null;
  const { holders } = groups.reduce((a, b) =>
    b.holders.length < a.holders.length ? b : a
  );
  if (holders.length < minHolders) return null;
  return { rate: groups.reduce((sum, g) => sum + g.rate, 0), holders };
};

// Whether more than half of the holders that shared the payout before it, and still
// hold enough to show its rate, share this one too. A holder that left cannot
// confirm anything, and neither can one that was not paid before.
const isSharedAgain = (previous, holders, receipts, balanceAt) => {
  const time = Math.max(...receipts.map((r) => r.time));
  const left = (previous?.holders ?? []).filter(
    (holder) => Number(balanceAt(holder, time)) * previous.rate * SAME_RATE >= 1
  );
  const again = left.filter((holder) => holders.includes(holder));
  return !left.length || again.length * 2 > left.length;
};

// Whole weeks, so the window holds as many weekends as it pays for. A week
// that starts on a holiday has no payout to count from and takes one more.
const windowStart = (days) => {
  const last = days[days.length - 1];
  const starts = [7, 14, 21].map((n) => days.indexOf(last - n));
  return starts.find((i) => i >= 0) ?? -1;
};

// payouts: { day, rate } from the window's start to its end, rate null when the
// day's income could not be told apart. paysAhead: a payout is the income of
// the days that follow it (Friday's holds the weekend), not of those before.
const windowYield = (payouts, paysAhead = false) => {
  let income = 0;
  let days = 0;
  for (let i = 1; i < payouts.length; i++) {
    const { rate } = payouts[paysAhead ? i - 1 : i];
    if (rate === null) {
      // Its days are not the ones up to the next payout, so they stay unknown.
      if (paysAhead) return null;
      continue;
    }
    income += rate;
    days += payouts[i].day - payouts[i - 1].day;
  }
  const span = payouts[payouts.length - 1].day - payouts[0].day;
  return days * 2 > span ? (income / days) * YEAR * 100 : null;
};

// periods: Map of day to receipts, oldest first. A day's payout is null when
// it cannot be confirmed.
const dailyPayouts = ({ periods, balanceAt }) => {
  let last = null;
  return [...periods].map(([day, receipts]) => {
    const payout = confirmPayout(
      receipts.map((r) => ({ ...r, base: r.before })),
      1,
      MAX_PAYOUT_DAYS,
      1
    );
    if (!payout || !isSharedAgain(last, payout.holders, receipts, balanceAt))
      return { day, rate: null };
    last = payout;
    return { day, rate: payout.rate };
  });
};

const middle = (values) =>
  [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)];

// The middle of the last three windows. Issuers move a payout by a day around
// holidays and month ends, which puts one window's end off for that day.
const dailyYieldOf = (payouts, paysAhead) => {
  const windows = [];
  for (let end = 1; end <= payouts.length; end++) {
    const start = windowStart(payouts.slice(0, end).map(({ day }) => day));
    if (start < 0) continue;
    const value = windowYield(payouts.slice(start, end), paysAhead);
    if (value !== null) windows.push(value);
  }
  if (!windows.length) return null;
  const usual = middle(windows);
  return middle(
    windows
      .filter((value) => Math.abs(value / usual - 1) <= MAX_WEEK_DRIFT)
      .slice(-3)
  );
};

// The last payout over the days it covers: the calendar month before it, or the
// days since the payout before it. Each one is confirmed by itself, by enough holders
// and enough of the supply, so what was rejected once is never a payout later. Until
// this month's is confirmed the last one stands, so the figure never drops to 0.
const monthlyYieldOf = (
  { periods: receiptsByDay, balanceAt, supplyAt },
  now,
  { symbol, sinceLastPayout, minHolders, minSupplyShare }
) => {
  if (!(minHolders >= 2) || !(minSupplyShare >= 0))
    throw new Error(`${symbol}: minHolders and minSupplyShare are required`);

  const daysOf = (month) =>
    [...receiptsByDay.keys()].filter(
      (day) =>
        day >= dayOf(monthStart(now, month)) &&
        day < dayOf(monthStart(now, month + 1))
    );

  const isPaidToEnough = (holders, receipts) => {
    const before = Math.min(...receipts.map((r) => r.time)) - 1 / DAY;
    const held = holders.reduce(
      (sum, holder) => sum + Number(balanceAt(holder, before)),
      0
    );
    return held >= Number(supplyAt(before)) * minSupplyShare;
  };

  const payoutOf = (month, start) =>
    daysOf(month)
      .map((day) => {
        const receipts = receiptsByDay.get(day);
        const end = sinceLastPayout ? day : dayOf(monthStart(now, month));
        const payout = confirmPayout(
          receipts.map((r) => ({
            ...r,
            ...heldBetween(r.history, start, end),
          })),
          end - start,
          end - start,
          minHolders
        );
        return (
          payout &&
          isPaidToEnough(payout.holders, receipts) && {
            ...payout,
            month,
            day,
            days: end - start,
          }
        );
      })
      .filter(Boolean)
      .reduce(
        (a, b) => (a && a.holders.length >= b.holders.length ? a : b),
        null
      );

  let last = null;
  let latest = null;
  for (let month = -MONTHS_BACK; month <= 0; month++) {
    // Without a payout the month before, nobody knows since when this one counts.
    const isDated = !sinceLastPayout || last?.month === month - 1;
    const start =
      sinceLastPayout && isDated ? last.day : dayOf(monthStart(now, month - 1));
    const payout = payoutOf(month, start);
    if (!payout) continue;
    last = payout;
    if (isDated && month > -MONTHS_BACK) latest = payout;
  }
  if (!latest) return null;
  // A month without any receipt ends it: the fund has stopped paying this way.
  for (let month = latest.month + 1; month < 0; month++)
    if (!daysOf(month).length) return null;
  if (latest.month < 0 && daysOf(0).length)
    console.error(
      `${symbol}: this month's payout is not confirmed yet, the last one stands`
    );
  return (latest.rate / latest.days) * YEAR * 100;
};

// Receipts by UTC day, for the days isPayDay accepts.
const getReceipts = async ({ address, payer = ZERO }, since, now, isPayDay) => {
  const times = [];
  for (let time = since; time < now; time += DAY) times.push(time);
  const [toBlock, midnights] = await Promise.all([
    getLatestBlock(),
    getBlocksAt(times),
  ]);
  times.push(now);
  const blocks = [...midnights, toBlock];
  // In days. Blocks between two midnights are evenly spaced, near enough.
  const timeOf = (block) => {
    const next = blocks.findIndex((b) => b > block);
    if (next < 0) return now / DAY;
    const share =
      (block - blocks[next - 1]) / (blocks[next] - blocks[next - 1]);
    return (times[next - 1] + share * (times[next] - times[next - 1])) / DAY;
  };
  const logs = await getLogs({
    target: address,
    eventAbi: TRANSFER,
    fromBlock: blocks[0],
    toBlock,
  });
  const transfers = logs
    .map((log) => ({
      block: Number(log.blockNumber),
      index: Number(log.logIndex ?? log.index),
      from: log.args.from.toLowerCase(),
      to: log.args.to.toLowerCase(),
      amount: BigInt(log.args.value),
    }))
    .sort((a, b) => a.block - b.block || a.index - b.index)
    .map((t) => ({ ...t, time: timeOf(t.block) }));

  const holders = [
    ...new Set(transfers.filter((t) => t.from === payer).map((t) => t.to)),
  ];
  const [{ output }, supply] = await Promise.all([
    readSoon(() =>
      sdk.api.abi.multiCall({
        chain: CHAIN,
        block: toBlock,
        abi: 'erc20:balanceOf',
        calls: holders.map((holder) => ({ target: address, params: [holder] })),
      })
    ),
    readSoon(() =>
      sdk.api.erc20.totalSupply({
        target: address,
        chain: CHAIN,
        block: toBlock,
      })
    ),
  ]);
  return replayReceipts(
    transfers,
    holders.map((holder, i) => [holder, BigInt(output[i].output)]),
    payer,
    (time) => (isPayDay(Math.floor(time)) ? Math.floor(time) : undefined),
    BigInt(supply.output)
  );
};

const dailyYield = async (fund, now) => {
  const today = dayOf(now);
  const since = (today - DAILY_LOOKBACK_DAYS) * DAY;
  const payouts = dailyPayouts(await getReceipts(fund, since, now, () => true));
  const last = payouts.findLast(({ rate }) => rate !== null);
  if (!last || today - last.day > MAX_PAYOUT_AGE_DAYS) return null;
  return dailyYieldOf(payouts, fund.paysAhead);
};

const monthlyYield = async (fund, now) => {
  const [first, last] = fund.payDays;
  const isPayDay = (day) => {
    const date = new Date(day * DAY * 1000).getUTCDate();
    return date >= first && date <= last;
  };
  return monthlyYieldOf(
    await getReceipts(fund, monthStart(now, -MONTHS_BACK), now, isPayDay),
    now,
    fund
  );
};

// Franklin's contracts state the rate and the day of every payout. The seven
// newest days are the window, since income is paid for weekends too.
const statedYield = (events) => {
  const byDay = new Map();
  for (const { date, rate, isNegativeYield } of events)
    byDay.set(
      dayOf(Number(date)),
      (Number(rate) / 1e18) * (isNegativeYield ? -1 : 1)
    );
  const last = Math.max(...byDay.keys());
  const rates = [0, 1, 2, 3, 4, 5, 6].map((n) => byDay.get(last - n));
  if (rates.includes(undefined)) return null;
  return (rates.reduce((a, b) => a + b, 0) / 7) * YEAR * 100;
};

const dividendYield = async ({ dividends }, now) => {
  const [toBlock, [fromBlock]] = await Promise.all([
    getLatestBlock(),
    getBlocksAt([(dayOf(now) - 10) * DAY]),
  ]);
  const events = await getLogs({
    target: dividends,
    eventAbi: DIVIDEND,
    fromBlock,
    toBlock,
  });
  return events.length ? statedYield(events.map(({ args }) => args)) : null;
};

const getYield = (fund, now) => {
  if (fund.dividends) return dividendYield(fund, now);
  return fund.payDays ? monthlyYield(fund, now) : dailyYield(fund, now);
};

const supplyReaders = {
  solana: utils.getTotalSupply,
  // address: code and issuer, joined by a dash
  stellar: async (address) => {
    const [code, issuer] = address.split('-');
    const { _embedded } = await utils.getData(
      `https://horizon.stellar.org/assets?asset_code=${code}&asset_issuer=${issuer}`
    );
    const [asset] = _embedded.records;
    return (
      Number(asset.balances.authorized) +
      Number(asset.liquidity_pools_amount) +
      Number(asset.contracts_amount)
    );
  },
  aptos: async (address) => {
    const read = async (type) =>
      (
        await utils.getData(
          `https://fullnode.mainnet.aptoslabs.com/v1/accounts/${address}/resource/0x1::fungible_asset::${type}`
        )
      ).data;
    const [supply, { decimals }] = await Promise.all([
      read('ConcurrentSupply'),
      read('Metadata'),
    ]);
    return Number(supply.current.value) / 10 ** decimals;
  },
};

// Raw units, so 18-decimal supplies stay exact; never below zero.
const circulatingUnits = (supply, inventory) => {
  const held = BigInt(supply) - BigInt(inventory);
  return held < 0n ? 0n : held;
};

const getEvmSupply = async (address, chain, payer) => {
  // Same block for both reads, as getReceipts does.
  const exclude = payer && chain === CHAIN;
  const block = exclude ? await getLatestBlock() : undefined;
  const [supply, decimals, inventory] = await Promise.all([
    readSoon(() =>
      sdk.api.erc20.totalSupply({ target: address, chain, block })
    ),
    readSoon(() => sdk.api.erc20.decimals(address, chain)),
    // Tokens the issuer still holds are not invested.
    exclude
      ? readSoon(() =>
          sdk.api.erc20.balanceOf({
            target: address,
            owner: payer,
            chain,
            block,
          })
        )
      : { output: 0 },
  ]);
  if (!exclude)
    return Number(supply.output) / 10 ** Number(decimals.output);
  return (
    Number(circulatingUnits(supply.output, inventory.output)) /
    10 ** Number(decimals.output)
  );
};

// funds: { symbol, address } on Ethereum, where the income is read, and
//   otherChains  { chain: address } of the same share class, which earns the
//                same income
//   dividends    contract that emits DividendDistributed; without it the
//                token's own transfers are read
//   payer        wallet the income is sent from, when it is not a mint.
//                Ethereum TVL leaves out the tokens it still holds
//   paysAhead    see windowYield
//   payDays      [first, last] day of the month a monthly payer pays on
//   sinceLastPayout  a monthly payout holds the days since the one before it,
//                    not the calendar month
//   minHolders, minSupplyShare  a monthly payout counts when this many holders show
//                    its rate and held this part of the supply. Purchases reach
//                    neither: set them from the fund's own payouts
const getMintIncomePools = async (project, funds) => {
  const now = Math.floor(Date.now() / 1000);
  const tokensOf = ({ address, otherChains }) =>
    Object.entries({ [CHAIN]: address, ...otherChains });
  const chains = funds.flatMap(tokensOf).map(([chain]) => chain);
  setUpWithoutCheck(chains.filter((chain) => !supplyReaders[chain]));
  const prices = await utils.getPriceApiCoins(
    funds.flatMap(tokensOf).map(([chain, address]) => `${chain}:${address}`)
  );

  const getTvl = async (payer, [chain, address]) => {
    const price = prices[`${chain}:${address}`]?.price;
    if (!price) throw new Error(`no price on ${chain}`);
    return (
      (await (supplyReaders[chain] ?? getEvmSupply)(address, chain, payer)) *
      price
    );
  };

  const getFundPools = async (fund) => {
    const skip = (what, { reason }) =>
      console.error(
        `${project} ${fund.symbol}: ${what}, pool skipped`,
        reason?.message ?? reason ?? ''
      );
    const tokens = tokensOf(fund);
    const [income, ...tvls] = await Promise.allSettled([
      getYield(fund, now),
      ...tokens.map((token) => getTvl(fund.payer, token)),
    ]);
    if (!Number.isFinite(income.value)) {
      skip('no readable payout', income);
      return [];
    }
    return tokens.flatMap(([chain, address], i) => {
      if (!Number.isFinite(tvls[i].value)) {
        skip(`no TVL on ${chain}`, tvls[i]);
        return [];
      }
      return {
        pool: `${address}-${chain}`,
        chain: utils.formatChain(chain),
        project,
        symbol: fund.symbol,
        tvlUsd: tvls[i].value,
        apyBase: income.value,
        underlyingTokens: [address],
        token: address,
      };
    });
  };

  const pools = (await Promise.all(funds.map(getFundPools))).flat();
  if (!pools.length) throw new Error(`${project}: no fund could be read`);
  return pools;
};

module.exports = { getMintIncomePools };

// self-check: node src/adaptors/mintIncome.js
if (require.main === module) {
  const assert = require('assert');
  const near = (actual, expected) =>
    assert(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
  const receipt = (holder, amount, base, traded = false) => ({
    holder,
    amount,
    base,
    traded,
  });
  const daily = (receipts, minHolders = 1) =>
    confirmPayout(receipts, 1, MAX_PAYOUT_DAYS, minHolders);

  // a purchase is far outside a day's income
  near(daily([receipt('a', 100, 1e6), receipt('b', 5e5, 1e6)]).rate, 1e-4);
  assert.strictEqual(daily([receipt('a', 5e5, 1e6)]), null);
  // a late payout and the day's own are both income when the holders agree
  near(
    daily([
      receipt('a', 300, 1e6),
      receipt('b', 300, 1e6),
      receipt('a', 100, 1e6),
      receipt('b', 100, 1e6),
    ]).rate,
    4e-4
  );
  // one holder with two receipts in the income range: one may be a purchase
  assert.strictEqual(
    daily([receipt('a', 200, 1e6), receipt('a', 100, 1e6)]),
    null
  );
  // holders that disagree have no majority
  assert.strictEqual(
    daily([receipt('a', 100, 1e6), receipt('b', 200, 1e6)]),
    null
  );
  // the rate is that of a holder that did not trade, not of the largest one
  near(daily([receipt('a', 101, 1e6, true), receipt('b', 10, 1e5)]).rate, 1e-4);
  // more than half of the holders of the payout before have to share the rate
  const paidOn = (day, holders) => [
    day,
    holders.map((holder) => ({
      holder,
      amount: 100,
      before: 1e6,
      time: day,
    })),
  ];
  const ratesOf = (days, balanceAt = () => 1000000n) =>
    dailyPayouts({ periods: new Map(days), balanceAt }).map(({ rate }) => rate);
  assert.deepStrictEqual(
    ratesOf([
      paidOn(1, ['a', 'b', 'c']),
      paidOn(2, ['a']),
      paidOn(3, ['a', 'b']),
    ]),
    [1e-4, null, 1e-4]
  );
  // two others with one rate do not confirm it for them
  assert.deepStrictEqual(
    ratesOf([paidOn(1, ['a', 'b', 'c']), paidOn(2, ['x', 'y'])]),
    [1e-4, null]
  );
  // one of two holders leaves, down to dust: the other one's payouts count from
  // then on, and a lone mint before that still does not
  const twoThenOne = [
    paidOn(1, ['a', 'b']),
    paidOn(2, ['a']),
    paidOn(3, ['a']),
  ];
  assert.deepStrictEqual(ratesOf(twoThenOne), [1e-4, null, null]);
  assert.deepStrictEqual(
    ratesOf(twoThenOne, (holder, time) =>
      holder === 'b' && time >= 3 ? 400n : 1000000n
    ),
    [1e-4, null, 1e-4]
  );

  // whole weeks; one that starts on a holiday takes another week
  assert.strictEqual(windowStart([13, 14, 17, 18, 19, 20, 21]), 1);
  assert.strictEqual(windowStart([7, 10, 11, 12, 13, 17, 18, 19, 20, 21]), 0);
  assert.strictEqual(windowStart([18, 19, 20, 21]), -1);

  // Friday 1 to Friday 8, one a day: Monday's payout holds the weekend
  const week = [1, 4, 5, 6, 7, 8].map((day) => ({ day, rate: 1e-4 }));
  week[1].rate = 3e-4;
  near(windowYield(week), 3.65);
  // paid ahead, Friday 1 holds the weekend and Friday 8 is not earned yet
  const ahead = [1, 4, 5, 6, 7, 8].map((day) => ({ day, rate: 1e-4 }));
  ahead[0].rate = 3e-4;
  ahead[5].rate = 4e-4;
  near(windowYield(ahead, true), 3.65);
  // a day that could not be read leaves the window with its days
  const without = (payouts, isUnread) =>
    payouts.map((p) => (isUnread(p.day) ? { ...p, rate: null } : p));
  near(windowYield(without(week, (day) => day === 4)), 3.65);
  assert.strictEqual(windowYield(without(week, (day) => day < 7)), null);
  // paid ahead, an unread payout hides a number of days nobody can tell
  assert.strictEqual(
    windowYield(
      without(ahead, (day) => day === 4),
      true
    ),
    null
  );

  const month = (rateOn) =>
    Array.from({ length: 30 }, (_, i) => ({ day: i, rate: rateOn(i) }));
  // one window whose end slipped does not move the figure
  near(dailyYieldOf(month((day) => (day === 29 ? 5e-5 : 1e-4))), 3.65);
  // a lone holder's purchase that passes for a payout: the week before stands
  near(dailyYieldOf(month((day) => (day === 25 ? 9e-4 : 1e-4))), 3.65);

  // balances are counted back from today's: income, a purchase and a sale
  const { periods, balanceAt, supplyAt } = replayReceipts(
    [
      { time: 1, from: ZERO, to: 'a', amount: 10n },
      { time: 2, from: ZERO, to: 'a', amount: 500n },
      { time: 3, from: 'a', to: 'b', amount: 200n },
      { time: 11, from: ZERO, to: 'a', amount: 13n },
    ],
    [['a', 1323n]],
    ZERO,
    (time) => (time < 10 ? 'one' : 'two'),
    2000n
  );
  // 523 were minted since, 13 of them on day 11
  assert.deepStrictEqual([0, 2, 11].map(supplyAt), [1477n, 1987n, 2000n]);
  const [income, purchase] = periods.get('one');
  assert.deepStrictEqual(
    [income.before, purchase.before, periods.get('two')[0].before],
    [1000n, 1010n, 1310n]
  );
  assert.deepStrictEqual(
    [balanceAt('a', 0), balanceAt('a', 2), balanceAt('a', 12)],
    [1000n, 1510n, 1323n]
  );
  // 1010 for a day, 1510 for a day, 1310 for two
  assert.deepStrictEqual(heldBetween(income.history, 1, 5), {
    base: 1285,
    traded: true,
  });
  assert.deepStrictEqual(heldBetween(income.history, 4, 12), {
    base: (1310 * 7 + 1323) / 8,
    traded: false,
  });

  const at = (iso) => Date.parse(iso) / 1000;
  const paid = (iso, receipts) => [
    dayOf(at(iso)),
    receipts.map(([holder, ppm]) => ({
      holder,
      amount: ppm,
      history: [{ time: -Infinity, balance: 1000000n }],
    })),
  ];
  const all = (ppm) => ['a', 'b', 'c'].map((holder) => [holder, ppm]);
  const until = [paid('2026-10-02', all(3000)), paid('2026-11-03', all(3100))];
  // more than half of a supply of 5 million, five holders with a million each
  const enough = { minHolders: 2, minSupplyShare: 0.5 };
  const calendar = { sinceLastPayout: false, ...enough };
  const payoutDays = { sinceLastPayout: true, ...enough };
  const held = (periods, supply = 5000000n) => ({
    periods,
    balanceAt: () => 1000000n,
    supplyAt: () => supply,
  });
  const read = (december, now, fund) =>
    monthlyYieldOf(held(new Map([...until, ...december])), at(now), fund);
  const october = 3.65; // 3,100 ppm over 31 days

  // November is paid on December 2, also after a purchase the day before, and
  // stands until January's payout
  const december = [
    paid('2026-12-01', [['a', 4000]]),
    paid('2026-12-02', all(3000)),
  ];
  near(read(december, '2026-12-20', calendar), 3.65);
  near(read(december.slice(1), '2027-01-01', calendar), 3.65);
  // the same payout over the 29 days since November 3
  near(read(december, '2026-12-20', payoutDays), (0.003 / 29) * 36500);
  // before the payout lands, one purchase or two of another size: October stands
  const lone = [paid('2026-12-01', [['a', 4270]])];
  near(read(lone, '2026-12-01', calendar), october);
  near(read(lone, '2026-12-01', payoutDays), (0.0031 / 32) * 36500);
  near(
    read([paid('2026-12-02', [['b', 1930]])], '2026-12-02', calendar),
    october
  );
  near(
    read(
      [
        paid('2026-12-02', [
          ['a', 1930],
          ['b', 5000],
        ]),
      ],
      '2026-12-02',
      calendar
    ),
    october
  );
  // part of the payout is in, too few holders yet for one of this size
  until[1] = paid(
    '2026-11-03',
    ['a', 'b', 'c', 'd', 'e'].map((h) => [h, 3100])
  );
  near(
    read([paid('2026-12-02', all(3000).slice(1))], '2026-12-02', calendar),
    october
  );
  // five holders are paid in September and October; in November two of them get
  // another amount. It is not income in November and not after the month ends
  const five = ['a', 'b', 'c', 'd', 'e'];
  const rejected = held(
    new Map([
      ...['2026-09-02', '2026-10-02'].map((day) =>
        paid(
          day,
          five.map((h) => [h, 3000])
        )
      ),
      paid('2026-11-03', [
        ['a', 2000],
        ['b', 2000],
      ]),
      paid('2026-12-02', [['a', 9000]]),
      paid('2027-01-04', [['b', 7000]]),
    ])
  );
  const rejectedAt = (iso, since = 0) => {
    const seen = [...rejected.periods].filter(
      ([day]) => day >= since && day * DAY < at(iso)
    );
    return monthlyYieldOf(held(new Map(seen)), at(iso), calendar);
  };
  // October's 3,000 ppm over September's 30 days
  near(rejectedAt('2026-11-20'), 3.65);
  near(rejectedAt('2026-12-01'), 3.65);
  // later it is the oldest payout that is still read, and still not the yield
  assert.strictEqual(rejectedAt('2027-02-01', dayOf(at('2026-11-01'))), null);
  // two holders with 40 percent of the supply get the same small amount month after
  // month, or three wallets that were not paid before do: neither is ever income
  for (const [holders, supply] of [
    [['a', 'b'], 5000000n],
    [['x', 'y', 'z'], 8000000n],
  ])
    for (let month = 0; month < 6; month++) {
      const months = [9, 10, 11, 12, 13, 14, 15, 16].map((m) => {
        const receipts = m < 11 ? five : holders;
        return paid(
          new Date(Date.UTC(2026, m - 1, 2)).toISOString(),
          receipts.map((h) => [h, m < 11 ? 3000 : 2000])
        );
      });
      const today = Date.UTC(2026, 10 + month, 1) / 1000;
      const seen = months.filter(
        ([day]) => day * DAY < today && day * DAY >= monthStart(today, -3)
      );
      const value = monthlyYieldOf(
        held(new Map(seen), supply),
        today,
        calendar
      );
      assert(value === null || Math.abs(value - 3.65) < 1e-9, `${value}`);
    }
  // a fund that does not say what confirms its payouts has none
  assert.throws(() => read(december, '2026-12-20', { sinceLastPayout: false }));
  // a batch of unequal purchases the day after a payout does not move its date
  const unequal = held(
    new Map([
      paid('2026-10-01', all(3000)),
      paid('2026-11-02', all(3100)),
      paid(
        '2026-11-03',
        five.map((h, i) => [h, 3000 + i * 500])
      ),
      paid('2026-12-01', all(2970)),
    ])
  );
  near(
    monthlyYieldOf(unequal, at('2026-12-20'), payoutDays),
    (0.00297 / 29) * 36500
  );
  // a fund with one holder has no monthly yield
  assert.strictEqual(
    monthlyYieldOf(
      held(
        new Map([
          paid('2026-11-03', [['a', 3100]]),
          paid('2026-12-02', [['a', 3000]]),
        ])
      ),
      at('2026-12-20'),
      calendar
    ),
    null
  );
  // no payout for a whole month: the last one does not stand any longer
  assert.strictEqual(read([], '2027-01-20', calendar), null);

  // seven days of stated rates, several events a day; a gap gives no yield
  const events = [1, 2, 3, 4, 5, 6, 7, 7].map((day) => ({
    date: BigInt(day * DAY),
    rate: BigInt(1e14),
    isNegativeYield: false,
  }));
  near(statedYield(events), 3.65);
  assert.strictEqual(statedYield(events.filter((_, i) => i !== 3)), null);

  // a part counts once two operators gave the same logs, whatever the others do
  const rpcs = {
    refuses: () => Promise.reject(new Error('range too wide')),
    hangs: () => new Promise(() => {}),
    leavesOut: async () => [],
    answers: async (part) => [part],
  };
  const readFrom = (...names) =>
    readParts(
      [1, 2, 3],
      names.map(([url, operator]) => ({ url, operator })),
      (name, part) => rpcs[name](part)
    );
  (async () => {
    const logs = await readFrom(
      ['hangs', 'a'],
      ['refuses', 'b'],
      ['leavesOut', 'c'],
      ['answers', 'd'],
      ['answers', 'e']
    );
    assert.deepStrictEqual(logs.sort(), [1, 2, 3]);
    await assert.rejects(
      readFrom(['answers', 'a'], ['answers', 'a'], ['leavesOut', 'b']),
      /no two RPC operators/
    );

    // a read that fails or hangs is started again
    const answers = [rpcs.refuses, rpcs.hangs, rpcs.answers];
    assert.deepStrictEqual(await readSoon(() => answers.shift()('ok')), ['ok']);
    await assert.rejects(readSoon(rpcs.refuses), /range too wide/);
    // payer inventory is left out of circulating supply, never below zero
    assert.strictEqual(
      circulatingUnits(
        '112111435630000000000000000',
        '100000000000000000000000000'
      ),
      12111435630000000000000000n
    );
    near(
      Number(
        circulatingUnits(
          '112111435630000000000000000',
          '100000000000000000000000000'
        )
      ) / 1e18,
      12111435.63
    );
    assert.strictEqual(circulatingUnits(100n, 150n), 0n);
    console.log('ok');
  })();
}
