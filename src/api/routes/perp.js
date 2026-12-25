const express = require('express');
const router = express.Router();
const paidRoute = require('../paidRoute');

router.route('/perps').get(paidRoute('/api/perpFundingRates'));

module.exports = router;
