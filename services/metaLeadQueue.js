const mongoose = require("mongoose");
const { settings, leadEvent, sendEvent, hash } = require("./metaConversions");

const receipt = new mongoose.Schema({
  _id: String, eventId: { type: String, required: true }, mode: String, event: mongoose.Schema.Types.Mixed,
  status: String, attempts: Number, availableAt: Date, expiresAt: { type: Date, expires: 0 },
}, { versionKey: false, bufferCommands: false });
receipt.index({ mode: 1, eventId: 1 }, { unique: true });
receipt.index({ mode: 1, status: 1, availableAt: 1 });
const Queue = mongoose.model("MetaLeadReceipt", receipt);
const modeOf = config => config.testCode ? "test:" + config.testCode : "live";

// One receipt per captured lead, including concurrent submissions or retries with a new UUID.
async function recordLead(req, source, identity) {
  try {
    const config = settings();
    const event = leadEvent(req, identity, config);
    if (!event) return;
    const mode = modeOf(config);
    const expiresAt = new Date(Date.now() + 7 * 86400000);
    const id = hash([mode, source, identity.key].join("|"));
    const item = await Queue.findOneAndUpdate({ _id: id }, { $setOnInsert: {
      eventId: event.event_id, event, mode, expiresAt, status: "pending", attempts: 0, availableAt: new Date(),
    } }, { upsert: true, new: true, projection: { eventId: 1 }, maxTimeMS: 750, timeoutMS: 1000 }).lean();
    if (item.eventId === event.event_id) return item.eventId;
  } catch {
    console.warn("Meta lead receipt unavailable");
  }
}

async function deliverNext() {
  const config = settings();
  if (!config) return false;
  const now = new Date();
  const available = { mode: modeOf(config), status: "pending", availableAt: { $lte: now } };
  // A worker may have exited after claiming its last attempt.
  await Queue.updateMany({ ...available, attempts: { $gte: 2 } },
    { $set: { status: "failed" }, $unset: { event: 1, expiresAt: 1 } });
  const item = await Queue.findOneAndUpdate({ ...available, attempts: { $lt: 2 } }, {
    $set: { availableAt: new Date(now.getTime() + 30000) }, $inc: { attempts: 1 },
  }, { sort: { availableAt: 1 }, new: true }).lean();
  if (!item) return false;
  let sent = false;
  try { sent = await sendEvent(item.event, config); }
  catch { console.warn("Meta conversion delivery unavailable"); }
  const done = sent || item.attempts >= 2;
  const change = done
    ? { $set: { status: sent ? "sent" : "failed" }, $unset: { event: 1, expiresAt: 1 } }
    : { $set: { availableAt: new Date(Date.now() + 2000) } };
  await Queue.updateOne({ _id: item._id, attempts: item.attempts }, change);
  return true;
}

function startMetaWorker() {
  const config = settings();
  if (!config) return;
  console.info("Meta Lead worker started", { mode: config.testCode ? "test" : "live", hashedPII: config.hashedPII });
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { while (await deliverNext()) { /* drain due events */ } }
    catch { console.warn("Meta lead queue temporarily unavailable"); }
    finally { busy = false; }
  }, 2500);
  timer.unref();
}
module.exports = { recordLead, startMetaWorker, deliverNext };
