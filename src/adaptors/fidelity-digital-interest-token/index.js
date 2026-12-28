const { getMintIncomePools } = require('../mintIncome');

const funds = [
  {
    symbol: 'FDIT',
    address: '0x48ab4e39ac59f4e88974804b04a991b3a402717f',
    // Fidelity mints to this wallet and sends the income on to each holder,
    // on the second business day of the month.
    payer: '0xf3b6af412e77d441edefaa165d1632881bf00222',
    payDays: [2, 6],
    // Two or three holders have nearly all of it.
    minHolders: 2,
    minSupplyShare: 0.5,
  },
];

module.exports = {
  protocolId: '7845',
  timetravel: false,
  apy: () => getMintIncomePools('fidelity-digital-interest-token', funds),
  url: 'https://institutional.fidelity.com/app/funds-and-products/9053/fidelity-treasury-digital-fund-onchain-class-fyoxx.html',
};
