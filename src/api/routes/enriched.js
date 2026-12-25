const express = require('express');
const router = express.Router();
const enriched = require('../controllers/enriched');
const sunsetNotice = require('../sunsetNotice');
const paidRoute = require('../paidRoute');

router
  .route('/poolsEnriched')
  .get(sunsetNotice('/yields/v1/pools'), enriched.getPoolEnriched);
router.route('/poolsPro').get(paidRoute('/yields/v1/pools'));
router.route('/poolsOld').get(paidRoute('/yields/v1/pools'));
router.route('/poolsBorrow').get(paidRoute('/yields/v1/poolsBorrow'));

module.exports = router;
