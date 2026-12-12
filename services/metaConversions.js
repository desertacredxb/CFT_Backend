const { createHash } = require("node:crypto");
const { isIP } = require("node:net");

const GRAPH_VERSION = "v27.0";
const PIXEL = "1154743300484855";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const publicPaths = new Set([
  "/", "/contact", "/about", "/blogs", "/category/dabba-trading/", "/disclaimer",
  "/features", "/knowledge", "/knowledge/commodity-trading", "/knowledge/equity-trading",
  "/knowledge/future-options", "/knowledge/intraday-trading", "/knowledge/margin-trading",
  "/knowledge/trading", "/lead-form", "/market-ai", "/markets", "/markets/comex",
  "/markets/crypto", "/markets/forex", "/markets/mcx", "/markets/nse-f-o",
  "/markets/us-stocks-indices", "/privacy-policy", "/products", "/products/comex",
  "/products/forex", "/products/cfd-instrument", "/products/commodity", "/products/indexes",
  "/products/stocks", "/signup", "/terms-conditions"
]);
const hash = value => createHash("sha256").update(value).digest("hex");

function testSiteOrigin(env = process.env) {
  if (!env.META_TEST_EVENT_CODE || !env.META_TEST_SITE_ORIGIN) return;
  try {
    const url = new URL(env.META_TEST_SITE_ORIGIN);
    if (url.protocol === "https:" && url.origin === env.META_TEST_SITE_ORIGIN) return url.origin;
  } catch { /* A malformed preview origin must never enable cross-origin tracking. */ }
}

function settings(env = process.env) {
  if (env.META_PIXEL_ID !== PIXEL || !env.META_CAPI_ACCESS_TOKEN) return null;
  return { token: env.META_CAPI_ACCESS_TOKEN, testCode: env.META_TEST_EVENT_CODE || "",
    origin: testSiteOrigin(env) || "https://www.mastertrader.co.in", hashedPII: env.META_SEND_HASHED_PII === "true" };
}

function submittedId(req) {
  const meta = req.body.meta;
  return meta?.consent === true && typeof meta.event_id === "string" && uuid.test(meta.event_id) ? meta.event_id : undefined;
}

function leadEvent(req, identity, config, now = Date.now()) {
  const meta = req.body.meta;
  if (!config || !submittedId(req)) return;
  // These are public marketing enquiries. Never reuse this mapper for the trading ledger.
  if (req.body.isDemo || req.body.virtual || /demo|virtual/i.test(String(req.body.accountType || ""))) return;
  let source;
  try { source = new URL(meta.source); } catch { return; }
  if (source.origin !== config.origin || req.headers.origin !== source.origin ||
      source.username || source.password || !publicPaths.has(source.pathname.replace(/\/$/, "").toLowerCase() || "/")) return;
  const user = {};
  // Render fronts inbound web traffic with Cloudflare. On other hosts use the peer address.
  const cf = req.headers["cf-connecting-ip"];
  const forwarded = req.headers["x-forwarded-for"];
  const proxyIp = [cf, forwarded].find(value => typeof value === "string" && isIP(value.trim()));
  const ip = process.env.RENDER === "true" ? proxyIp?.trim() : req.ip;
  if (typeof ip === "string" && isIP(ip)) user.client_ip_address = ip;
  const ua = req.headers["user-agent"];
  if (typeof ua === "string" && ua.length <= 1024) user.client_user_agent = ua;
  if (typeof meta.fbp === "string" && /^fb\.\d+\.\d{10,13}\.\d{1,30}$/.test(meta.fbp)) user.fbp = meta.fbp;
  if (typeof meta.fbc === "string" && /^fb\.\d+\.\d{10,13}\.[A-Za-z0-9_-]{6,500}$/.test(meta.fbc)) user.fbc = meta.fbc;
  if (identity.userId) user.external_id = [hash(String(identity.userId))];
  if (config.hashedPII) {
    const email = String(identity.email || "").trim().toLowerCase();
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) user.em = [hash(email)];
    // These forms accept Indian domestic numbers. Preserve explicitly international numbers.
    const phone = String(identity.phone || "").trim();
    const digits = phone.replace(/\D/g, "");
    if (/^\+/.test(phone) && /^[1-9]\d{7,14}$/.test(digits)) user.ph = [hash(digits)];
    else if (/^[6-9]\d{9}$/.test(digits)) user.ph = [hash("91" + digits)];
  }
  return { event_name: "Lead", event_id: meta.event_id, event_time: Math.floor(now / 1000),
    action_source: "website", event_source_url: source.origin + source.pathname, user_data: user };
}

async function sendEvent(event, config, request = fetch) {
  const payload = { data: [event] };
  if (config.testCode) payload.test_event_code = config.testCode;
  // Bearer authentication keeps credentials out of access logs and query strings.
  const response = await request(`https://graph.facebook.com/${GRAPH_VERSION}/${PIXEL}/events`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + config.token },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(3000), redirect: "error",
  });
  const result = await response.json();
  const received = Number.isSafeInteger(result.events_received) ? result.events_received : 0;
  const trace = typeof result.fbtrace_id === "string" && /^[\w-]{1,128}$/.test(result.fbtrace_id) ? result.fbtrace_id : undefined;
  console.info("Meta conversion response", { status: response.status, events_received: received, fbtrace_id: trace });
  return response.ok && received === 1;
}
module.exports = { testSiteOrigin, settings, submittedId, leadEvent, sendEvent, hash };
