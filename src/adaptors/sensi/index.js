const { symbol } = require('../impermax-v2/abi');
const { REWARD_TOKEN } = require('../line-token-rewards/config');
const utils = require('../utils')

// WBNB on BSC
const WBNB = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c';

const SY_pool = async() => {

    console.log("running")
    const TVL = Number(await utils.getData(utils.proUrl('https://api.llama.fi/tvl/sensi')))
    const APY = await utils.getData("https://sensi-autotask-rebalance.sensible-finance.workers.dev/syAPR")

    const SY_pool_metrics = {
        pool: '0x21B656d3818A1dD07B800c1FE728fB81921af3A3',
        chain: utils.formatChain('bsc'),
        project: 'sensi',
        symbol: 'BNB',
        tvlUsd: TVL,
        apy: APY,
        poolMeta: "Automated Farm",
        underlyingTokens: [WBNB],
    }

    return [SY_pool_metrics]
}

module.exports = {
  protocolId: '5361',
    timetravel: false,
    apy: SY_pool,
    url: "https://app.sensi.fi/",
}
