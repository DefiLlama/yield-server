const express = require('express');
const router = express.Router();
const yieldControllers = require('../controllers/yield');
const sunsetNotice = require('../sunsetNotice');
const paidRoute = require('../paidRoute');

router
  .route('/chart/:pool')
  .get(sunsetNotice('/yields/v1/chart/{pool}'), yieldControllers.getYieldHistory);
router
  .route('/chartLendBorrow/:pool')
  .get(paidRoute('/yields/v1/chartLendBorrow/{pool}'));
router.route('/volume/:pool').get(yieldControllers.getVolumeHistory);

module.exports = router;
