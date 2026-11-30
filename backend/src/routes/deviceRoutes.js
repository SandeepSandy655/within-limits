const express = require("express");

const {
  registerDevice,
  getDevice,
  getAllDevices,
  getNearbyDevices,
  getConnectedDevices,
} = require("../controllers/deviceController");

const router = express.Router();
const { requireMobileUser, requireOwnDevice } = require("../middleware/mobileAuth");
const service = require("../services/deviceService");
const { getConnectedDeviceIds } = require("../services/connectionService");
const { emitToDevice } = require("../sockets/connectedDevices");
const { startBackgroundSession, stopBackgroundSession, uploadBackgroundLocation, revokeBackgroundToken } = require("../services/backgroundTrackingService");
// This credential can upload GPS for one installation only; it cannot call other APIs.
router.post("/background-location", async (req, res, next) => {
  try { res.json(await uploadBackgroundLocation(/^Bearer\s+(.+)$/i.exec(req.get("authorization") || "")?.[1], req.body)); }
  catch (error) { if (!error.status) error.status = 400; next(error); }
});
router.post("/background-location/stop", async (req, res, next) => {
  try { res.json(await revokeBackgroundToken(/^Bearer\s+(.+)$/i.exec(req.get("authorization") || "")?.[1], req.body?.deviceId)); }
  catch (error) { next(error); }
});
router.use(requireMobileUser);

router.post("/background/start", requireOwnDevice(), async (req, res, next) => {
  try { res.json(await startBackgroundSession(req.body.deviceId, req.mobileUser.uid)); } catch (error) { next(error); }
});
router.post("/background/stop", requireOwnDevice(), async (req, res, next) => {
  try { res.json(await stopBackgroundSession(req.body.deviceId, req.mobileUser.uid)); } catch (error) { next(error); }
});

router.post("/register", registerDevice);
// The join flow waits for this authenticated GPS upload before checking proximity.
router.post("/location", requireOwnDevice(), async (req, res, next) => {
  try {
    const { deviceId, latitude, longitude, accuracy, timestamp, speed, heading } = req.body;
    if (typeof timestamp !== "string") throw new Error("A current GPS timestamp is required.");
    await service.updateDeviceLocation(deviceId, latitude, longitude, accuracy, timestamp, speed, heading);
    res.json({ success: true });
  } catch (error) { error.status = 400; next(error); }
});

router.post("/sharing", requireOwnDevice(), async (req, res, next) => {
  try {
    await service.setLocationSharing(req.body.deviceId, req.body.sharingEnabled);
    const peers = await getConnectedDeviceIds(req.body.deviceId);
    for (const peerId of peers) emitToDevice(peerId, "sharing-changed", { deviceId: req.body.deviceId, sharingEnabled: req.body.sharingEnabled });
    res.json({ success: true });
  } catch (error) { error.status = 400; next(error); }
});
router.get("/nearby", requireOwnDevice("query"), getNearbyDevices);
router.get("/connected/:deviceId", requireOwnDevice("params"), getConnectedDevices);


router.get("/:deviceId", requireOwnDevice("params"), getDevice);

module.exports = router;
