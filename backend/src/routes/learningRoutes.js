const router = require("express").Router();
const requireAdmin = require("../middleware/adminAuth");
const { learningStatus, recordingStatus, startRecording, stopRecording } = require("../services/learningService");
router.use(requireAdmin);
router.get("/recordings", async (req, res) => {
  res.set("Cache-Control", "no-store").json(await recordingStatus(req.adminUser, req.query.routeId, req.query.kind));
});
router.get("/", async (req, res, next) => {
  try { res.set("Cache-Control", "no-store"); res.json(await learningStatus(req.adminUser)); } catch (error) { next(error); }
});
router.post("/recordings", async (req, res, next) => {
  try { res.status(201).json(await startRecording(req.body, req.adminUser)); } catch (error) { next(error); }
});
router.post("/recordings/:id/stop", async (req, res, next) => {
  try { res.json(await stopRecording(req.params.id, req.adminUser)); } catch (error) { next(error); }
});
module.exports = router;
