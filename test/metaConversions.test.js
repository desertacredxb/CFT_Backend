const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { settings, leadEvent, sendEvent, hash } = require("../services/metaConversions");
const { recordLead, deliverNext } = require("../services/metaLeadQueue");
const mongoose = require("mongoose");

const cfg = { origin: "https://www.mastertrader.co.in", token: "local-test-placeholder", testCode: "TEST00000", hashedPII: false };
const source = "https://www.mastertrader.co.in";
const identity = { phone: "+919876543210", email: " Test@example.invalid " };
const req = () => ({
  body: { meta: { event_id: randomUUID(), source: source + "/campaign/new?utm_source=meta&other=private&fbclid=abcdef#private",
    fbp: "fb.1.1700000000000.1234", fbc: "fb.1.1700000000000.abcdef" } },
  ip: "192.0.2.4", headers: { origin: source, referer: "https://other.example/ad?private=1#fragment", "user-agent": "synthetic client" },
});

test("any site path accepts tracking parameters and strips its query and fragment without a checkbox", () => {
  const r = req();
  const e = leadEvent(r, identity, cfg, 1700000000123);
  assert.equal(e.event_id, r.body.meta.event_id);
  assert.equal(e.event_name, "Lead");
  assert.equal(e.event_time, 1700000000);
  assert.equal(e.event_source_url, source + "/campaign/new");
  assert.deepEqual(e.user_data, { client_ip_address: r.ip, client_user_agent: "synthetic client",
    fbp: r.body.meta.fbp, fbc: r.body.meta.fbc });
  assert.equal(e.custom_data, undefined);
});
test("invalid UUIDs, demo events, and unrelated origins are excluded", () => {
  for (const change of [
    r => delete r.body.meta, r => r.body.meta.event_id = "bad",
    r => r.body.meta.source = "https://other.example/signup", r => r.headers.origin = "https://example.org",
    r => r.body.accountType = "virtual", r => r.body.isDemo = true,
  ]) {
    const r = req(); change(r); assert.equal(leadEvent(r, identity, cfg), undefined);
  }
});
test("hashes normalized optional matching fields only with the setting enabled", () => {
  const e = leadEvent(req(), { ...identity, userId: "example-internal-id" }, { ...cfg, hashedPII: true });
  assert.deepEqual(e.user_data.em, [hash("test@example.invalid")]);
  assert.deepEqual(e.user_data.ph, [hash("919876543210")]);
  assert.deepEqual(e.user_data.external_id, [hash("example-internal-id")]);
  assert.equal(settings({}), null);
  assert.equal(settings({ META_PIXEL_ID: "1154743300484855", META_CAPI_ACCESS_TOKEN: "local" }).hashedPII, false);
});
test("proxy IPs use the Render edge and ignore untrusted forwarded chains", () => {
  const old = process.env.RENDER; process.env.RENDER = "true";
  try {
    const r = req(); r.headers["x-forwarded-for"] = "198.51.100.1, 198.51.100.2";
    assert.equal(leadEvent(r, identity, cfg).user_data.client_ip_address, undefined);
    r.headers["x-forwarded-for"] = "198.51.100.3";
    assert.equal(leadEvent(r, identity, cfg).user_data.client_ip_address, "198.51.100.3");
    r.headers["cf-connecting-ip"] = "203.0.113.4";
    assert.equal(leadEvent(r, identity, cfg).user_data.client_ip_address, "203.0.113.4");
  } finally { if (old === undefined) delete process.env.RENDER; else process.env.RENDER = old; }
});
test("Graph API request uses isolated test mode, a timeout, and credential-free URLs", async () => {
  const event = leadEvent(req(), identity, cfg);
  for (const code of ["TEST00000", ""]) {
    const sent = await sendEvent(event, { ...cfg, testCode: code }, async (url, opts) => {
      assert.equal(url, "https://graph.facebook.com/v27.0/1154743300484855/events");
      assert.ok(opts.signal); const body = JSON.parse(opts.body);
      assert.deepEqual(body.data, [event]); assert.equal(body.test_event_code, code || undefined);
      return { ok: true, status: 200, json: async () => ({ events_received: 1, fbtrace_id: "synthetic" }) };
    });
    assert.equal(sent, true);
  }
});

// Only a disposable, loopback test database may be used for this integration case.
test("Mongo receipts, concurrent submissions, bounded retry and test/live isolation", {
  skip: !process.env.META_LOCAL_TEST_PORT,
}, async () => {
  const port = process.env.META_LOCAL_TEST_PORT; assert.match(port, /^\d{1,5}$/);
  const oldFetch = global.fetch;
  process.env.META_PIXEL_ID = "1154743300484855";
  process.env.META_CAPI_ACCESS_TOKEN = "local-placeholder";
  process.env.META_TEST_EVENT_CODE = "TEST00000";
  await mongoose.connect(`mongodb://127.0.0.1:${port}/meta_test_${randomUUID().replaceAll("-", "")}`, { serverSelectionTimeoutMS: 2500 });
  try {
    const queue = mongoose.model("MetaLeadReceipt"); await queue.init();
    const r = req();
    const receipts = await Promise.all([r,r,r].map(value => recordLead(value, identity)));
    assert.equal(await queue.countDocuments(), 1);
    const legacy = req();
    await queue.create({ _id: "legacy-key", mode: "test:TEST00000", eventId: legacy.body.meta.event_id, status: "sent" });
    assert.equal(await recordLead(legacy, identity), legacy.body.meta.event_id);
    assert.equal(await queue.countDocuments({eventId: legacy.body.meta.event_id}), 1);
    await queue.deleteOne({_id: "legacy-key"});
    const winner = await queue.findOne().lean();
    assert.ok(receipts.includes(winner.eventId));
    let calls = 0;
    global.fetch = async () => { calls++; throw new Error("synthetic network failure"); };
    delete process.env.META_TEST_EVENT_CODE;
    assert.equal(await deliverNext(), false); assert.equal(calls, 0);
    process.env.META_TEST_EVENT_CODE = "TEST00000";
    await Promise.all([deliverNext(), deliverNext()]); assert.equal(calls, 1);
    await queue.updateOne({}, { availableAt: new Date() });
    await deliverNext(); assert.equal(calls, 2);
    assert.equal(await deliverNext(), false);
    let row = await queue.findOne().lean(); assert.equal(row.status, "failed"); assert.equal(row.event, undefined);
    const next = req();
    assert.equal(await recordLead(next, identity), next.body.meta.event_id);
    assert.equal(await queue.countDocuments(), 2);
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ events_received: 1 }) });
    await deliverNext();
    row = await queue.findOne({ eventId: next.body.meta.event_id }).lean();
    assert.equal(row.status, "sent"); assert.equal(row.event, undefined);
  } finally {
    global.fetch = oldFetch; await mongoose.connection.dropDatabase(); await mongoose.disconnect();
  }
});
