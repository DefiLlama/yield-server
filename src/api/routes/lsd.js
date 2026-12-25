const express = require('express');
const router = express.Router();
const paidRoute = require('../paidRoute');

router.route('/lsdRates').get(paidRoute('/api/lstRates'));

module.exports = router;
