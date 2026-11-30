const express = require("express");
const { requireMobileUser, requireOwnDevice } = require("../middleware/mobileAuth");
const { getNotifications, markNotificationsRead } = require("../services/notificationService");
const router = express.Router();
router.use(requireMobileUser);
router.get("/trail-groups", async (req, res) => {
  res.set("Cache-Control", "no-store").json({ success: true, groups: await require("../services/trailSos").leaderGroups(req.mobileUser.uid) });
});
router.post("/trail-groups/:groupId/sos", async (req, res) => {
  res.json(await require("../services/trailSos").sendSos(req.params.groupId, req.body?.requestKey, req.mobileUser.uid));
});
router.post('/push-token', requireOwnDevice(), async (req, res, next) => {
  try { await require('../services/pushService').registerPushToken(req.body.deviceId, req.body.token); res.json({ success: true }); }
  catch (error) { error.status = 400; next(error); }
});
router.post('/push-token/remove', requireOwnDevice(), async (req, res, next) => {
  try { await require('../services/pushService').unregisterPushToken(req.body.deviceId); res.json({ success: true }); }
  catch (error) { next(error); }
});
router.get("/device/:deviceId", requireOwnDevice("params"), async (req, res, next) => {
  try { res.json({ success: true, ...await getNotifications(req.params.deviceId) }); }
  catch (error) { next(error); }
});
router.post("/read", requireOwnDevice(), async (req, res, next) => {
  try { await markNotificationsRead(req.body.deviceId, req.body.ids); res.json({ success: true }); }
  catch (error) { error.status = 400; next(error); }
});
module.exports = router;
