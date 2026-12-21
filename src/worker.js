// The Whimsical Pig — website back end (Cloudflare Worker)
//
// Static pages (index.html, shop.html, admin.html, ...) are served from the repo
// by Cloudflare's asset hosting. This Worker handles:
//
//   GET  /api/products                  shop items from Square, with stock left
//   POST /api/quote                     cart -> subtotal, shipping, tax and total from Square
//   POST /api/pay                       cart + card token -> Square order and payment, on our page
//   POST /api/checkout                  cart -> Square's own checkout page (used if there's
//                                       no SQUARE_APPLICATION_ID for the on-page card form)
//   POST /api/square-webhook            Square notices: payments, stock and item changes
//   POST /api/order-request             "Start an Order" form -> saved for the admin page
//   POST /api/admin/login | logout      admin password login
//   ... /api/admin/*                    admin page: requests, online orders, items, stock, setup check
//
// Square is the one place for shop items, prices, photos and stock. Anything in
// the Square category named SQUARE_SHOP_CATEGORY ("Website" unless set) shows in
// the online shop, so in-store and online sales come out of the same stock count.
//
// Secrets (Cloudflare dashboard -> Worker -> Settings -> Variables and Secrets):
//   ADMIN_PASSWORD                 password for /admin
//   SQUARE_ACCESS_TOKEN            from the Square Developer app
//   SQUARE_LOCATION_ID             the shop's Square location
// Settings (wrangler.jsonc "vars", not secret):
//   SQUARE_APPLICATION_ID          the Square app's Application ID; turns on the card
//                                  form on our own page
//   SQUARE_LOCATION_ID, SHIPPING_FEE  see below
// Optional:
//   SQUARE_WEBHOOK_SIGNATURE_KEY   from a Square webhook subscription; only needed to
//                                  record payments made on Square's own checkout page
//   SQUARE_ENVIRONMENT             "sandbox" while testing (default: production)
//   SQUARE_SHOP_CATEGORY           Square category shown online (default "Website")
//   SHIPPING_FEE                   flat shipping charge in dollars, e.g. "12.95".
//                                  Not set = pick up at the shop only.
//   SQUARE_WEBHOOK_URL             the webhook URL as typed in Square, if the site
//                                  is reached through a different address

const SQUARE_VERSION = "2026-05-20";
const HOLD_MINUTES = 30;          // stock is held this long while a customer is paying
const CATALOG_SECONDS = 60;       // how long the shop list from Square is reused
const SESSION_DAYS = 7;
const MAX_CART_LINES = 20;
const MAX_QTY = 20;
const LOGIN_TRIES = 8;            // wrong passwords allowed per 15 minutes
const MAX_REQUEST_FILES = 8;
const MAX_REQUEST_FILE_BYTES = 15_000_000;  // full-size phone photos; stored in pieces (below)
const MAX_REQUEST_TOTAL_BYTES = 60_000_000;
const FILE_PART_BYTES = 1_500_000;          // D1 rows hold up to 2 MB, so files are split into parts

const REQUEST_STATUSES = ["new", "quoted", "waiting on items", "in production", "ready", "done"];
const ORDER_STATUSES = ["new", "ready", "done"];

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS requests (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     ref TEXT NOT NULL,
     type TEXT NOT NULL DEFAULT '',
     name TEXT NOT NULL DEFAULT '',
     email TEXT NOT NULL DEFAULT '',
     phone TEXT NOT NULL DEFAULT '',
     needed_by TEXT NOT NULL DEFAULT '',
     fulfill TEXT NOT NULL DEFAULT '',
     summary TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'new',
     note TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
  // Customer uploads are kept apart: only the admin can open them.
  `CREATE TABLE IF NOT EXISTS request_files (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     request_id INTEGER NOT NULL,
     name TEXT NOT NULL,
     mime TEXT NOT NULL,
     data BLOB NOT NULL
   )`,
  // Online shop orders. items is JSON: [{ variation_id, name, qty, price_cents }]
  `CREATE TABLE IF NOT EXISTS shop_orders (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     kind TEXT NOT NULL DEFAULT 'shop',
     items TEXT NOT NULL DEFAULT '[]',
     subtotal_cents INTEGER NOT NULL DEFAULT 0,
     paid_cents INTEGER,
     fulfillment TEXT NOT NULL DEFAULT 'pickup',
     status TEXT NOT NULL DEFAULT 'pending',
     handled TEXT NOT NULL DEFAULT 'new',
     note TEXT NOT NULL DEFAULT '',
     square_order_id TEXT UNIQUE,
     square_payment_id TEXT,
     buyer_name TEXT,
     buyer_email TEXT,
     buyer_phone TEXT,
     ship_to TEXT,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     paid_at TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS kv (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL,
     expires_at INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS login_fails (ip TEXT NOT NULL, at INTEGER NOT NULL)`,
  // Website visits: a count per day, page and where the visitor came from. No cookies,
  // no addresses, nothing about the person.
  `CREATE TABLE IF NOT EXISTS page_views (
     day TEXT NOT NULL, path TEXT NOT NULL, source TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (day, path, source)
   )`,
  // The rest of a customer's file after its first part (request_files.data)
  `CREATE TABLE IF NOT EXISTS request_file_parts (
     file_id INTEGER NOT NULL,
     idx INTEGER NOT NULL,
     data BLOB NOT NULL,
     PRIMARY KEY (file_id, idx)
   )`,
  // Photos added from the admin page: gallery photos, replacements for the
  // site's own photos, and banner pictures. Each has a big and a small copy.
  `CREATE TABLE IF NOT EXISTS site_photos (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     kind TEXT NOT NULL DEFAULT 'gallery',
     grp TEXT NOT NULL DEFAULT '',
     caption TEXT NOT NULL DEFAULT '',
     full BLOB NOT NULL,
     small BLOB NOT NULL,
     mime TEXT NOT NULL DEFAULT 'image/jpeg',
     sort INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
  // Discount and referral codes for custom orders (Admin → Codes)
  `CREATE TABLE IF NOT EXISTS promo_codes (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     code TEXT NOT NULL UNIQUE,
     offer TEXT NOT NULL DEFAULT '',
     who TEXT NOT NULL DEFAULT '',
     notes TEXT NOT NULL DEFAULT '',
     active INTEGER NOT NULL DEFAULT 1,
     ends TEXT NOT NULL DEFAULT '',
     max_uses INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
  // Order Board (board.html): one row per job the shop is working on
  `CREATE TABLE IF NOT EXISTS board_jobs (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     so TEXT NOT NULL DEFAULT '',
     customer TEXT NOT NULL DEFAULT '',
     phone TEXT NOT NULL DEFAULT '',
     email TEXT NOT NULL DEFAULT '',
     what TEXT NOT NULL DEFAULT '',
     due TEXT NOT NULL DEFAULT '',
     stage TEXT NOT NULL DEFAULT 'new',
     proof TEXT NOT NULL DEFAULT '',
     engraving TEXT NOT NULL DEFAULT '',
     materials TEXT NOT NULL DEFAULT '[]',
     notes TEXT NOT NULL DEFAULT '',
     request_id INTEGER,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
  // Orders app accounts: each person logs in with their own email and password
  `CREATE TABLE IF NOT EXISTS users (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     email TEXT NOT NULL UNIQUE,
     name TEXT NOT NULL DEFAULT '',
     role TEXT NOT NULL DEFAULT 'staff',
     pass TEXT NOT NULL,
     active INTEGER NOT NULL DEFAULT 1,
     last_login TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
  `CREATE TABLE IF NOT EXISTS user_sessions (
     token TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL,
     expires INTEGER NOT NULL
   )`,
  // Who changed what on the Order Board
  `CREATE TABLE IF NOT EXISTS board_activity (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     job_id INTEGER NOT NULL,
     who TEXT NOT NULL DEFAULT '',
     what TEXT NOT NULL,
     at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
];

// Changes to tables that may already exist from an earlier version
const MIGRATIONS = [
  `ALTER TABLE requests ADD COLUMN note TEXT NOT NULL DEFAULT ''`,
  `UPDATE requests SET status = 'in production' WHERE status = 'in progress'`,
  `ALTER TABLE requests ADD COLUMN notified TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE shop_orders ADD COLUMN notified TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE requests ADD COLUMN shopvox_id TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE requests ADD COLUMN shopvox_error TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE request_files ADD COLUMN share_key TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE requests ADD COLUMN unit TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE requests ADD COLUMN convert_key TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE requests ADD COLUMN shopvox_order TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE requests ADD COLUMN answers TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE requests ADD COLUMN promo TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE board_jobs ADD COLUMN sv_id TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE board_jobs ADD COLUMN sv_state TEXT NOT NULL DEFAULT ''`,
  `CREATE UNIQUE INDEX IF NOT EXISTS board_jobs_sv ON board_jobs (sv_id) WHERE sv_id != ''`,
  `ALTER TABLE board_jobs ADD COLUMN total REAL`,
  `ALTER TABLE board_jobs ADD COLUMN balance REAL`,
  `ALTER TABLE board_jobs ADD COLUMN company_id TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE board_jobs ADD COLUMN stage_at TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE board_jobs ADD COLUMN called_at TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE board_jobs ADD COLUMN remind_on TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE board_jobs ADD COLUMN remind_text TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE board_jobs ADD COLUMN sv_updated TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE users ADD COLUMN perms TEXT NOT NULL DEFAULT ''`,
  // Orders that came in from shopVOX start "not sorted": no to-dos until someone says where they are
  `ALTER TABLE board_jobs ADD COLUMN sorted INTEGER NOT NULL DEFAULT 1`,
  `UPDATE board_jobs SET sorted = 0 WHERE sv_id != '' AND stage = 'new' AND proof = '' AND engraving = '' AND materials IN ('', '[]') AND remind_on = '' AND notes = ''`,
  // No more quotes: quotes are sales orders now
  `UPDATE board_jobs SET stage = 'new' WHERE stage = 'quote' AND draft = ''`,
  // A website order linked to an order already out (or -1: not an order)
  `ALTER TABLE requests ADD COLUMN job_id INTEGER`,
  // The person on a shopVOX order (often a soldier ordering for their unit), for matching website orders
  `ALTER TABLE board_jobs ADD COLUMN contact TEXT NOT NULL DEFAULT ''`,
  // The order's folder on the NAS, e.g. /ORDERS/Smith
  `ALTER TABLE board_jobs ADD COLUMN folder TEXT NOT NULL DEFAULT ''`,
  // When the shop means to have it finished (the due date is when the customer gets it)
  `ALTER TABLE board_jobs ADD COLUMN finish_on TEXT NOT NULL DEFAULT ''`,
  // What each item is made of, with cost and price (from Figure price), as JSON
  `ALTER TABLE board_jobs ADD COLUMN parts TEXT NOT NULL DEFAULT ''`,
  // The order's date in shopVOX, for finding past orders
  `ALTER TABLE board_jobs ADD COLUMN ordered TEXT NOT NULL DEFAULT ''`,
  `CREATE INDEX IF NOT EXISTS board_jobs_sv ON board_jobs (sv_id)`,
  // A sales order still being worked out in the app (items and prices), not in shopVOX yet, as JSON
  `ALTER TABLE board_jobs ADD COLUMN draft TEXT NOT NULL DEFAULT ''`,
  // Indexes so each look-up reads a few rows, not every past order (D1 counts every row read)
  `CREATE INDEX IF NOT EXISTS board_jobs_svid ON board_jobs (sv_id)`,
  `CREATE INDEX IF NOT EXISTS board_jobs_so ON board_jobs (so)`,
  `CREATE INDEX IF NOT EXISTS board_jobs_stage ON board_jobs (stage)`,
  `CREATE INDEX IF NOT EXISTS board_jobs_updated ON board_jobs (updated_at)`,
  `CREATE INDEX IF NOT EXISTS board_jobs_request ON board_jobs (request_id)`,
  `CREATE INDEX IF NOT EXISTS request_files_request ON request_files (request_id)`,
  `CREATE INDEX IF NOT EXISTS requests_job ON requests (job_id)`,
];
// Open orders plus those changed in the last `days`, through the indexes (stage != 'done' alone reads every row)
const liveIds = days => `SELECT id FROM board_jobs WHERE stage < 'done' UNION ALL SELECT id FROM board_jobs WHERE stage > 'done'
  UNION ALL SELECT id FROM board_jobs WHERE updated_at > datetime('now', '-${days} days')`;

// ---- Your business: the name, town, sign-off, colour and logo the app and customer pages show.
// Set by an owner in Settings → Your business, so the app fits any shop.
const BIZ_DEFAULT = { name: "The Whimsical Pig", place: "Watertown, NY", signoff: "", phone: "", email: "", accent: "", logoAt: 0 };
let BRAND_NAME = BIZ_DEFAULT.name;
async function bizGet(env) {
  const v = ((await kvGet(env, "business")) || {}).value || {};
  const b = { ...BIZ_DEFAULT, name: env.BUSINESS_NAME || BIZ_DEFAULT.name, ...v };
  b.signoff = b.signoff || b.name;
  BRAND_NAME = b.name;
  return b;
}
const bizFoot = b => `<p class="hint">${htmlEsc(b.name)}${b.place ? " · " + htmlEsc(b.place) : ""}${b.phone ? " · " + htmlEsc(b.phone) : ""}</p>`;
async function bizSave(request, env, user) {
  const b = await readJson(request), have = await bizGet(env);
  const next = {
    name: cleanText(b.name, 80) || have.name, place: cleanText(b.place, 80), signoff: cleanText(b.signoff, 120),
    phone: cleanText(b.phone, 40), email: cleanEmail(b.email || ""),
    accent: /^#[0-9a-f]{6}$/i.test(b.accent || "") ? b.accent.toLowerCase() : "", logoAt: have.logoAt || 0,
  };
  await kvPut(env, "business", next, 0);
  await logTeam(env, user, "Changed the business details");
  return json({ ok: true, business: await bizGet(env) });
}
async function bizLogo(request, env, m, user) {
  if (m === "GET") {
    const l = ((await kvGet(env, "business_logo")) || {}).value;
    if (!l) return Response.redirect(new URL("/images/logo-mark.webp", request.url).toString(), 302);
    const bin = Uint8Array.from(atob(l.b64), c => c.charCodeAt(0));
    return new Response(bin, { headers: { "Content-Type": l.type, "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" } });
  }
  if (!user || user.role !== "owner") return json({ error: "Only an owner can change the logo." }, 403);
  const have = await bizGet(env);
  if (m === "DELETE") {
    await env.DB.prepare(`DELETE FROM kv WHERE key = 'business_logo'`).run();
    await kvPut(env, "business", { ...have, signoff: have.signoff === have.name ? "" : have.signoff, logoAt: 0 }, 0);
    return json({ ok: true, business: await bizGet(env) });
  }
  const type = (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  if (!/^image\/(png|jpeg|webp)$/.test(type)) return json({ error: "Pick a PNG, JPG or WebP picture." }, 400);
  const buf = new Uint8Array(await request.arrayBuffer());
  if (!buf.length || buf.length > 300 * 1024) return json({ error: "That picture is too big. Pick one under 300 KB." }, 400);
  let b64 = ""; for (let i = 0; i < buf.length; i += 0x8000) b64 += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  await kvPut(env, "business_logo", { type, b64: btoa(b64) }, 0);
  await kvPut(env, "business", { ...have, signoff: have.signoff === have.name ? "" : have.signoff, logoAt: Date.now() }, 0);
  await logTeam(env, user, "Changed the logo");
  return json({ ok: true, business: await bizGet(env) });
}
const bizPublic = b => ({ name: b.name, place: b.place, signoff: b.signoff, phone: b.phone, email: b.email, accent: b.accent, logoAt: b.logoAt });

// ---- Connections that keep working: Outlook's sign-in is renewed every day (Microsoft drops one
// that goes 90 days unused), the NAS is checked a few times a day, and anything that stops working,
// or is about to (the Microsoft app secret has an end date), shows at the top of the app for owners.
async function keepAlive(env) {
  const last = ((await kvGet(env, "keepalive_at")) || {}).value || 0;
  if (Date.now() - last < 6 * 3600e3) return;
  await kvPut(env, "keepalive_at", Date.now(), 0);
  const st = ((await kvGet(env, "ms_mail")) || {}).value;
  if (msReady(env) && st && st.refresh && (!st.refAt || Date.now() - st.refAt > 20 * 3600e3)) await msToken(env, true).catch(() => {});
  if (nasReady(env)) {
    let h;
    try { const r = await nasFetch(env, "PROPFIND", "/", { headers: { Depth: "0" }, slash: true }); h = { ok: r.status < 400, error: r.status < 400 ? "" : `The NAS said ${r.status}` }; }
    catch (e) { h = { ok: false, error: String(e.message || e) }; }
    await kvPut(env, "nas_health", { ...h, at: Date.now() }, 0);
  }
}
async function connHealth(env, sync) {
  const out = [];
  if (shopvoxReady(env)) {
    const s = sync || ((await kvGet(env, "sv_sync")) || {}).value || {};
    if (s.at && !s.ok && s.error) {
      const key = /401|403|unauthori|token|api key|forbidden/i.test(s.error);
      out.push({ key: "shopvox", name: "shopVOX", state: key ? "down" : "warn",
        say: key ? "shopVOX stopped accepting the app's key, so orders aren't updating." : `Couldn't reach shopVOX on the last check (${s.error}). It tries again by itself.`,
        fix: key ? "keys" : "" });
    }
  }
  if (msReady(env)) {
    const st = ((await kvGet(env, "ms_mail")) || {}).value || {};
    if (st.refresh && st.needs === "reconnect") out.push({ key: "email", name: "Outlook", state: "down", say: `Outlook${st.account ? " (" + st.account + ")" : ""} needs to be signed in again. Emails won't show or send until it is.`, fix: "reconnect" });
    else if (st.refresh && st.needs === "secret") out.push({ key: "email", name: "Outlook", state: "down", say: "The Microsoft app secret ran out or was changed, so email stopped. Make a new secret in Azure and paste it in Fix a problem → Keys & logins.", fix: "keys" });
    const end = /^\d{4}-\d{2}-\d{2}$/.test(env.MS_SECRET_EXPIRES || "") ? Date.parse(env.MS_SECRET_EXPIRES + "T12:00:00Z") : 0;
    const days = end ? Math.ceil((end - Date.now()) / 864e5) : null;
    if (days !== null && days <= 30 && st.needs !== "secret")
      out.push({ key: "email-secret", name: "Outlook", state: days <= 0 ? "down" : "warn",
        say: days <= 0 ? "The Microsoft app secret's end date has passed. Make a new one in Azure and paste it in Fix a problem → Keys & logins."
          : `The Microsoft app secret runs out in ${days} day${days === 1 ? "" : "s"} (${env.MS_SECRET_EXPIRES}). Make a new one in Azure before then and paste it in Fix a problem → Keys & logins.`, fix: "keys" });
  }
  if (nasReady(env)) {
    const h = ((await kvGet(env, "nas_health")) || {}).value;
    if (h && !h.ok && Date.now() - h.at < 2 * 864e5) out.push({ key: "nas", name: "NAS files", state: "warn", say: h.error || "Couldn't reach the NAS.", fix: "keys" });
  }
  return out;
}

// Keys and logins the owner can change in Settings (Settings → Keys & logins), so nobody needs the
// Cloudflare dashboard to fix a changed password or a new shopVOX key. A key saved there wins over
// the one in Cloudflare; "Use the Cloudflare one" removes it again. Saved keys are never sent back to the page.
const APP_KEYS = {
  SHOPVOX_ACCOUNT_ID: { group: "shopvox", label: "shopVOX account ID", secret: false },
  SHOPVOX_API_TOKEN: { group: "shopvox", label: "shopVOX API key", secret: true },
  NAS_URL: { group: "nas", label: "NAS address", secret: false },
  NAS_USER: { group: "nas", label: "NAS user name", secret: false },
  NAS_PASS: { group: "nas", label: "NAS password", secret: true },
  NAS_ACCESS_ID: { group: "nas", label: "Tunnel access ID", secret: false },
  NAS_ACCESS_SECRET: { group: "nas", label: "Tunnel access secret", secret: true },
  NAS_PREVIEW_URL: { group: "nas", label: "Preview helper address", secret: false },
  SEARCH_URL: { group: "designs", label: "Design Search address", secret: false },
  MS_CLIENT_ID: { group: "email", label: "Microsoft app (client) ID", secret: false },
  MS_CLIENT_SECRET: { group: "email", label: "Microsoft app secret", secret: true },
  MS_TENANT: { group: "email", label: "Microsoft tenant (leave blank for most shops)", secret: false },
  MS_SECRET_EXPIRES: { group: "email", label: "Date the Microsoft app secret runs out (YYYY-MM-DD, shown in Azure)", secret: false },
};
let keysCache = null;
async function savedKeys(env) {
  if (keysCache && Date.now() - keysCache.at < 5000) return keysCache.v;   // short: other copies of the app see a change within seconds
  const v = ((await kvGet(env, "app_keys").catch(() => null)) || {}).value || {};
  keysCache = { at: Date.now(), v };
  return v;
}
async function withKeys(env) {
  const v = await savedKeys(env), over = {};
  for (const k of Object.keys(APP_KEYS)) if (typeof v[k] === "string" && v[k]) over[k] = v[k];
  return Object.keys(over).length ? { ...env, ...over, _base: env } : env;
}
async function keysRoute(request, env, url, path, m, user) {
  if (user.role !== "owner") return json({ error: "Only an owner can change keys and logins." }, 403);
  const base = env._base || env, saved = await savedKeys(env);
  const view = (have = saved) => Object.entries(APP_KEYS).map(([k, d]) => {
    const app = have[k] || "", cf = base[k] || "";
    const val = app || cf, from = app ? "app" : cf ? "cloudflare" : "";
    return { key: k, group: d.group, label: d.label, secret: d.secret, from, shown: !val ? "" : d.secret ? "•••• " + String(val).slice(-4) : String(val) };
  });
  if (path === "/api/orders/keys" && m === "GET") return json({ keys: view() }, 200, { "Cache-Control": "no-store" });
  if (path === "/api/orders/keys" && m === "PUT") {
    const b = await readJson(request), next = { ...saved }, changed = [];
    for (const [k, v] of Object.entries(b.values || {})) {
      if (!APP_KEYS[k]) continue;
      const val = String(v ?? "").trim().slice(0, 2000);
      if (val) { next[k] = val; changed.push(APP_KEYS[k].label); }
    }
    for (const k of Array.isArray(b.clear) ? b.clear : []) if (APP_KEYS[k] && next[k]) { delete next[k]; changed.push(APP_KEYS[k].label + " (back to Cloudflare's)"); }
    if (next.NAS_URL && !/^https:\/\//i.test(next.NAS_URL)) return json({ error: "The NAS address has to start with https://" }, 400);
    if (next.MS_SECRET_EXPIRES && !/^\d{4}-\d{2}-\d{2}$/.test(next.MS_SECRET_EXPIRES)) return json({ error: "Type the secret's end date like 2027-06-30." }, 400);
    for (const k of ["SEARCH_URL", "NAS_PREVIEW_URL"]) if (next[k] && !/^https:\/\//i.test(next[k])) return json({ error: `The ${APP_KEYS[k].label} has to start with https://` }, 400);
    await kvPut(env, "app_keys", next, 0);
    keysCache = { at: Date.now(), v: next };
    if (changed.length) await logTeam(env, user, "Changed " + changed.join(", "));
    return json({ ok: true, keys: view(next) });
  }
  // Try a connection with what's saved now, and say in plain words what's wrong
  if (path === "/api/orders/keys/test" && m === "POST") {
    const g = String((await readJson(request)).group || ""), live = await withKeys(base);
    try {
      if (g === "shopvox") {
        if (!shopvoxReady(live)) return json({ ok: false, msg: "The shopVOX account ID or API key is missing." });
        const r = await shopvoxCall(live, "GET", "/sales_orders?page=1&per_page=1");
        await svCount(live, 1);
        if (r.ok) return json({ ok: true, msg: "shopVOX answered. It works." });
        return json({ ok: false, msg: r.status === 401 || r.status === 403 ? "shopVOX said the key is wrong or turned off. Make a new API key in shopVOX (Settings → API) and paste it here." : r.status === 404 ? "shopVOX doesn't know that account ID. Check it in shopVOX (Settings → API)." : "shopVOX didn't answer right now (" + r.status + "). Try again in a few minutes." });
      }
      if (g === "nas") {
        if (!nasReady(live)) return json({ ok: false, msg: "The NAS address, user name or password is missing." });
        const items = await nasList(live, "/", true);
        return json({ ok: true, msg: `The NAS answered: ${items.length} folders at the top.` });
      }
      if (g === "designs") {
        if (!live.SEARCH_URL) return json({ ok: false, msg: "The Design Search address is missing." });
        const headers = live.NAS_ACCESS_ID ? { "CF-Access-Client-Id": live.NAS_ACCESS_ID, "CF-Access-Client-Secret": live.NAS_ACCESS_SECRET || "" } : {};
        const r = await fetch(live.SEARCH_URL.replace(/\/+$/, "") + "/api/search?q=test&limit=1", { headers });
        return json(r.ok ? { ok: true, msg: "Design Search answered. It works." } : { ok: false, msg: `Design Search didn't answer (${r.status}). Is the shop computer on, with Design Search running?` });
      }
      // Why don't pictures show in Design Search? Check each place pictures come from and say which one is failing
      if (g === "previews") {
        const steps = [], say = (ok, text) => steps.push({ ok, text });
        const acc = live.NAS_ACCESS_ID ? { "CF-Access-Client-Id": live.NAS_ACCESS_ID, "CF-Access-Client-Secret": live.NAS_ACCESS_SECRET || "" } : {};
        const get = async (u, h = acc) => { try { return await fetchSameHost(u, { method: "GET", headers: h, signal: AbortSignal.timeout(20000) }); } catch { return null; } };
        if (!live.SEARCH_URL) say(false, "Design Search isn't connected, so there's nothing to show. Fill in the Design Search address under Keys & logins.");
        else {
          const base = live.SEARCH_URL.replace(/\/+$/, "");
          const r = await get(base + "/api/search?q=a&limit=40");
          if (!r) say(false, "Couldn't reach Design Search. Is the shop computer on, with Design Search open?");
          else if (r.status >= 300 && r.status < 400) say(false, "Cloudflare's lock is blocking Design Search. Whoever set up the NAS connection needs to add Design Search's address to the same lock.");
          else if (!r.ok) say(false, `Design Search answered with an error (${r.status}). Restart Design Search on the shop computer.`);
          else {
            const d = await r.json().catch(() => ({})), res = d.results || d.items || [];
            const own = res.filter(x => x.thumb);
            if (!res.length) say(false, "Design Search answered but found no designs. Its library may still be loading on the shop computer.");
            else say(own.length > 0, `Design Search has its own picture for ${own.length} of the first ${res.length} designs.${own.length < res.length ? " The rest need the preview helper (below)." : ""}`);
            if (own.length) {
              const t = await get(`${base}/thumb/${own[0].id}`), type = t ? t.headers.get("Content-Type") || "" : "";
              const size = t && t.ok ? (await t.arrayBuffer()).byteLength : 0;
              if (t && t.ok && /^image\//.test(type) && size < 1500) say(false, `Design Search sends empty pictures (${size} bytes each). On the shop computer, open Design Search and remake its previews.`);
              else if (t && t.status >= 300 && t.status < 400 && t.headers.get("location")) {
                const where = (() => { try { return new URL(t.headers.get("location"), base).host; } catch { return "another address"; } })();
                say(false, `Design Search sends picture requests to ${where}, an address only computers inside the shop can open. The app draws those pictures from the NAS instead (see the browser check below). To use Design Search's own pictures, its setting that sends people to ${where} needs turning off on the shop computer.`);
              }
              else say(!!(t && t.ok && /^image\//.test(type)), t && t.ok && /^image\//.test(type) ? `A Design Search picture came through fine (${Math.round(size / 1024)} KB).` :
                `Design Search's pictures aren't coming through (${t ? t.status + " " + type + (t.headers.get("location") ? " → " + t.headers.get("location").slice(0, 100) : "") : "no answer"}). On the shop computer, open Design Search and let it finish making previews, then try again.`);
            } else if (res.length) say(false, "Design Search hasn't made any pictures yet. On the shop computer, open Design Search and run its preview step (it makes the pictures for every design).");
          }
        }
        if (!live.NAS_PREVIEW_URL) say(false, "The preview helper isn't set up, so CorelDRAW and embroidery files can't get pictures. Fill in the Preview helper address under NAS files.");
        else if (!nasReady(live)) say(false, "The NAS login is missing, so the preview helper can't be asked. Fill in NAS files under Keys & logins.");
        else {
          const pr = await get(live.NAS_PREVIEW_URL.replace(/\/+$/, "") + "/ping", nasHeaders(live));
          say(!!(pr && pr.ok), pr && pr.ok ? "The preview helper on the shop computer answered." : pr && pr.status >= 300 && pr.status < 400 ? "Cloudflare's lock is blocking the preview helper. Its address needs adding to the same lock as the NAS." :
            `The preview helper on the shop computer didn't answer (${pr ? pr.status : "no answer"}). Make sure that computer is on and the preview helper is running (it starts with Windows).`);
        }
        const good = steps.every(x => x.ok);
        return json({ ok: good, msg: good ? "Everything previews need is working. If one design has no picture, that file may not be one that can be drawn." : "Found the problem: see the red line below.", steps });
      }
      if (g === "email") return json(msReady(live) ? { ok: true, msg: "Saved. Now press Connect Outlook and sign in to the shop's email." } : { ok: false, msg: "The Microsoft app ID or secret is missing." });
    } catch (err) {
      return json({ ok: false, msg: err instanceof NasError ? err.message : g === "designs" ? "Couldn't reach Design Search. Is the shop computer on, with Design Search open?" : "It didn't connect. Check the address and try again in a minute." });
    }
    return json({ error: "Unknown connection." }, 400);
  }
  return json({ error: "Not found" }, 404);
}

// Tables are set up once per change to SCHEMA/MIGRATIONS, not every time the Worker wakes up:
// the database remembers which version it has, so a normal start is one quick read.
let schemaReady = false;
const SCHEMA_VERSION = `${SCHEMA.length}.${MIGRATIONS.length}`;
async function ensureSchema(db) {
  if (schemaReady) return;
  try {
    const row = await db.prepare(`SELECT value FROM kv WHERE key = 'schema_version'`).first();
    if (row && JSON.parse(row.value) === SCHEMA_VERSION) { schemaReady = true; return; }
  } catch (e) { /* new database: no kv table yet */ }
  await db.batch(SCHEMA.map(sql => db.prepare(sql)));
  for (const sql of MIGRATIONS) {
    try { await db.prepare(sql).run(); } catch (e) { /* already applied */ }
  }
  await db.prepare(`INSERT OR REPLACE INTO kv (key, value, expires_at) VALUES ('schema_version', ?, 0)`).bind(JSON.stringify(SCHEMA_VERSION)).run();
  schemaReady = true;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path === "/robots.txt") return robots(url, env);
      if (path === "/review") return Response.redirect(env.REVIEW_URL || url.origin + "/", 302);
      if (path === "/sitemap.xml") return sitemap(url);
      if (path.startsWith("/api/")) {
        await ensureSchema(env.DB);
        env = await withKeys(env);
        return await route(request, env, url, path, ctx);
      }
      // A customer's quote: look at it, approve it, ask for changes or say no (link in the quote email)
      if (path.startsWith("/q/")) {
        await ensureSchema(env.DB);
        env = await withKeys(env);
        return await quotePage(request, env, url, path);
      }
      // A customer's proof: look at it, approve it or ask for changes (link in the proof email)
      if (path.startsWith("/p/")) {
        await ensureSchema(env.DB);
        return await proofPage(request, env, url, path);
      }
      if (isOrdersHost(url, env)) return ordersApp(request, env, url, path);
      return env.ASSETS.fetch(request);
    } catch (err) {
      console.error(err);
      return json({ error: "Something went wrong. Please try again." }, 500);
    }
  },
  // Every 30 minutes on weekdays (wrangler.jsonc "crons"): bring new and changed shopVOX
  // sales orders onto the Order Board, during shop hours only
  async scheduled(event, env, ctx) {
    await ensureSchema(env.DB);
    env = await withKeys(env);
    await keepAlive(env).catch(e => console.error("keep-alive", e));
    if (!shopvoxReady(env)) return;
    const now = new Date(), day = now.toLocaleDateString("en-US", { timeZone: "America/New_York", weekday: "short" });
    const hour = +now.toLocaleString("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" });
    if (day === "Sat" || day === "Sun" || hour < 8 || hour > 17) return;
    await ensureSchema(env.DB);
    // Nobody has the app open: skip. Opening it checks shopVOX first anyway.
    const seen = ((await kvGet(env, "app_seen")) || {}).value || 0;
    const hooks = await svHooksOn(env);
    if (!hooks && Date.now() - seen > 45 * 60e3) return;
    // With webhooks on, one safety check a day is enough
    const gap = hooks ? 20 * 3600 : 60;
    ctx.waitUntil(syncShopvox(env, { minGapSeconds: gap }).catch(err => console.error("shopVOX sync", err)));
  },
};

async function route(request, env, url, path, ctx) {
  const m = request.method;

  if (path === "/api/products" && m === "GET") return publicProducts(env);
  if (path === "/api/quote" && m === "POST") return quote(request, env);
  if (path === "/api/pay" && m === "POST") return pay(request, env, ctx);
  if (path === "/api/site" && m === "GET") return publicSite(env);
  if (path === "/api/hit" && m === "POST") return countVisit(request, env);
  if (path === "/api/code" && m === "GET") return publicCode(env, url.searchParams.get("c"));
  const pm = path.match(/^\/api\/photo\/(\d+)$/);
  if (pm && m === "GET") return servePhoto(env, +pm[1], url.searchParams.get("s") === "sm");
  if (path === "/api/checkout" && m === "POST") return checkout(request, env, url);
  if (path === "/api/square-webhook" && m === "POST") return squareWebhook(request, env);
  if (path === "/api/order-request" && m === "POST") return saveOrderRequest(request, env, ctx);
  const sf = path.match(/^\/api\/files\/(\d+)\/([a-f0-9]{32})$/);
  if (sf && m === "GET") return serveSharedFile(env, +sf[1], sf[2]);
  const ov = path.match(/^\/api\/order-view\/(\d+)\/([a-f0-9]{32})(\/photos\.zip)?$/);
  if (ov && m === "GET") return ov[3] ? orderPhotosZip(env, +ov[1], ov[2]) : orderViewPage(env, +ov[1], ov[2], url.origin);

  if (path === "/api/shopvox-webhook" && m === "POST") return svWebhook(request, env, ctx);
  if (path.startsWith("/api/orders/")) return ordersRoute(request, env, url, path, m);

  if (path === "/api/admin/login" && m === "POST") return login(request, env);
  if (path === "/api/admin/logout" && m === "POST") return logout();

  if (path.startsWith("/api/admin/")) {
    if (!(await isAdmin(request, env))) return json({ error: "Please log in." }, 401);
    if (path === "/api/admin/me" && m === "GET") return json({ ok: true });
    if (path === "/api/admin/status" && m === "GET") return setupStatus(request, env, url);
    if (path === "/api/admin/products" && m === "GET") return adminProducts(env, url);
    if (path === "/api/admin/stock" && m === "POST") return setStock(request, env);
    if (path === "/api/admin/catalog" && m === "GET") return adminCatalog(env);
    if (path === "/api/admin/items" && m === "POST") return createItem(request, env);
    if (path === "/api/admin/categories" && m === "POST") return createCategory(request, env);
    const im = path.match(/^\/api\/admin\/items\/([A-Za-z0-9_-]{1,64})(\/image)?$/);
    if (im && !im[2] && m === "PUT") return updateItem(request, env, im[1]);
    if (im && im[2] && m === "POST") return uploadItemImage(request, env, im[1]);
    if (path === "/api/admin/orders" && m === "GET") return listOrders(env);
    if (path === "/api/admin/notify" && m === "POST") return notifyCustomer(request, env);
    if (path === "/api/admin/codes" && m === "GET") return listCodes(env);
    if (path === "/api/admin/codes" && m === "POST") return saveCode(request, env, 0);
    const cm = path.match(/^\/api\/admin\/codes\/(\d+)$/);
    if (cm && m === "PUT") return saveCode(request, env, +cm[1]);
    if (cm && m === "DELETE") { await env.DB.prepare(`DELETE FROM promo_codes WHERE id = ?`).bind(+cm[1]).run(); return json({ ok: true }); }
    if (path === "/api/admin/site" && m === "GET") return adminSite(env);
    if (path === "/api/admin/site" && m === "PUT") return saveSite(request, env);
    if (path === "/api/admin/photos" && m === "POST") return addPhoto(request, env);
    const phm = path.match(/^\/api\/admin\/photos\/(\d+)$/);
    if (phm && m === "PUT") return updatePhoto(request, env, +phm[1]);
    if (phm && m === "DELETE") return deletePhoto(env, +phm[1]);
    const om = path.match(/^\/api\/admin\/orders\/(\d+)$/);
    if (om && m === "PUT") return updateOrder(request, env, +om[1]);
    if (om && m === "DELETE") return removeOrder(env, +om[1]);
    if (path === "/api/admin/requests" && m === "GET") return listRequests(env);
    const rm = path.match(/^\/api\/admin\/requests\/(\d+)$/);
    if (rm && m === "PUT") return updateRequest(request, env, +rm[1]);
    if (rm && m === "DELETE") return deleteRequest(env, +rm[1]);
    const rsv = path.match(/^\/api\/admin\/requests\/(\d+)\/shopvox$/);
    if (rsv && m === "POST") return sendRequestToShopvox(env, +rsv[1], url.origin);
    if (path === "/api/admin/shopvox-test" && m === "POST") return shopvoxTest(env);
    if (path === "/api/admin/shopvox-peek" && m === "GET") return shopvoxPeek(env);
    if (path === "/api/admin/visits" && m === "GET") return visitStats(env);
    if (path === "/api/admin/test-orders" && m === "DELETE") return deleteTestOrders(env);
    if (path === "/api/admin/backup" && m === "GET") return backup(env);
    // Versions (preview site only): what's live, what's on preview, go live, restore
    if (path.startsWith("/api/admin/versions")) {
      if (!env.PREVIEW) return json({ error: "Versions are managed on the preview site." }, 404);
      if (path === "/api/admin/versions" && m === "GET") return versionsInfo(env);
      if (path === "/api/admin/versions/go-live" && m === "POST") return goLive(request, env);
      if (path === "/api/admin/versions/restore" && m === "POST") return restoreVersion(request, env);
    }
    if (path === "/api/admin/preview-reset" && m === "POST") return resetPreviewData(env);
    const fm = path.match(/^\/api\/admin\/request-files\/(\d+)$/);
    if (fm && m === "GET") return serveRequestFile(env, +fm[1]);
  }
  return json({ error: "Not found" }, 404);
}

// ---------------------------------------------------------------- Square catalog

const squareReady = env => !!(env.SQUARE_ACCESS_TOKEN && env.SQUARE_LOCATION_ID);
const shopCategory = env => (env.SQUARE_SHOP_CATEGORY || "Website").trim();
const shippingCents = env => {
  const n = Math.round(Number(env.SHIPPING_FEE) * 100);
  return env.SHIPPING_FEE && Number.isFinite(n) && n >= 0 ? n : null;
};

// The shop list from Square, reused for CATALOG_SECONDS. If Square can't be
// reached, the last good list is used so the shop keeps working.
async function loadCatalog(env, fresh = false) {
  const cached = await kvGet(env, "catalog");
  if (!fresh && cached && cached.expires_at > Date.now()) return cached.value;
  try {
    const value = await fetchCatalog(env);
    await kvPut(env, "catalog", value, CATALOG_SECONDS);
    return value;
  } catch (err) {
    console.error("Square catalog failed", err.message);
    if (cached) return { ...cached.value, stale: true };
    throw err;
  }
}
const forgetCatalog = env => env.DB.prepare(`DELETE FROM kv WHERE key = 'catalog'`).run();

async function fetchCatalog(env) {
  const loc = env.SQUARE_LOCATION_ID;
  const name = shopCategory(env);
  const found = await squareOk(env, "POST", "/v2/catalog/search", {
    object_types: ["CATEGORY"],
    query: { exact_query: { attribute_name: "name", attribute_value: name } },
  });
  const category = (found.objects || []).find(o => !o.is_deleted);
  if (!category) return { category_found: false, items: [], fetched_at: Date.now() };

  // Every item in the shop category that's sold at this location
  const raw = [];
  let cursor;
  do {
    const page = await squareOk(env, "POST", "/v2/catalog/search-catalog-items", {
      category_ids: [category.id], enabled_location_ids: [loc], limit: 100, ...(cursor ? { cursor } : {}),
    });
    raw.push(...(page.items || []));
    cursor = page.cursor;
  } while (cursor);

  const atLocation = o => !o.is_deleted &&
    !(o.absent_at_location_ids || []).includes(loc) &&
    (o.present_at_all_locations !== false || (o.present_at_location_ids || []).includes(loc));

  const items = [];
  const lookupIds = new Set();
  for (const it of raw) {
    const d = it.item_data || {};
    if (d.is_archived || !atLocation(it)) continue;
    const variations = [];
    for (const v of d.variations || []) {
      const vd = v.item_variation_data || {};
      if (!atLocation(v) || vd.pricing_type === "VARIABLE_PRICING" || !vd.price_money) continue;
      const over = (vd.location_overrides || []).find(o => o.location_id === loc) || {};
      variations.push({
        id: v.id,
        name: vd.name || "",
        price_cents: Number(vd.price_money.amount) || 0,
        tracked: over.track_inventory ?? !!vd.track_inventory,
        sold_out: !!over.sold_out,
        stock: null,
      });
    }
    if (!variations.length) continue;
    const cats = (d.categories || []).map(c => c.id).filter(id => id !== category.id);
    if (d.reporting_category && d.reporting_category.id !== category.id) cats.unshift(d.reporting_category.id);
    const image = (d.image_ids || [])[0] || null;
    if (image) lookupIds.add(image);
    cats.forEach(id => lookupIds.add(id));
    items.push({
      id: it.id,
      name: d.name || "Item",
      description: (d.description_plaintext || "").trim().slice(0, 400),
      ordinal: ((d.categories || []).find(c => c.id === category.id) || {}).ordinal ?? null,
      image, cats, variations,
    });
  }

  // Photo addresses and category names
  const names = {};
  const ids = [...lookupIds];
  for (let i = 0; i < ids.length; i += 1000) {
    const got = await squareOk(env, "POST", "/v2/catalog/batch-retrieve", { object_ids: ids.slice(i, i + 1000) });
    for (const o of got.objects || []) {
      if (o.type === "IMAGE") names[o.id] = (o.image_data || {}).url;
      if (o.type === "CATEGORY") names[o.id] = (o.category_data || {}).name;
    }
  }

  // Stock counts for variations Square tracks
  const counts = await stockCounts(env, items.flatMap(it => it.variations.filter(v => v.tracked).map(v => v.id)));

  for (const it of items) {
    it.image = it.image ? names[it.image] || null : null;
    it.category = it.cats.map(id => names[id]).find(Boolean) || "";
    delete it.cats;
    for (const v of it.variations) if (v.tracked) v.stock = counts[v.id] ?? 0;
  }
  items.sort((a, b) => (a.ordinal ?? 1e9) - (b.ordinal ?? 1e9) || a.name.localeCompare(b.name));
  return { category_found: true, items, fetched_at: Date.now() };
}

// In-stock counts at the shop's location, by variation id
async function stockCounts(env, ids) {
  const counts = {};
  for (let i = 0; i < ids.length; i += 1000) {
    let c;
    do {
      const page = await squareOk(env, "POST", "/v2/inventory/counts/batch-retrieve", {
        catalog_object_ids: ids.slice(i, i + 1000), location_ids: [env.SQUARE_LOCATION_ID], states: ["IN_STOCK"], ...(c ? { cursor: c } : {}),
      });
      for (const n of page.counts || []) counts[n.catalog_object_id] = Math.floor(Number(n.quantity) || 0);
      c = page.cursor;
    } while (c);
  }
  return counts;
}

// Units held by customers who started checkout in the last HOLD_MINUTES
async function heldByVariation(env) {
  const { results } = await env.DB.prepare(
    `SELECT json_extract(j.value, '$.variation_id') AS v, SUM(json_extract(j.value, '$.qty')) AS n
       FROM shop_orders o, json_each(o.items) j
      WHERE o.status = 'pending' AND o.created_at > datetime('now', '-${HOLD_MINUTES} minutes')
      GROUP BY v`
  ).all();
  return Object.fromEntries(results.map(r => [r.v, r.n]));
}

// How many a customer can buy right now: null = no limit (Square isn't counting it)
function available(v, held, preorder) {
  if (v.sold_out) return 0;
  if (preorder) return null;               // pre-orders are made to order
  if (!v.tracked) return null;
  return Math.max(0, v.stock - (held[v.id] || 0));
}

// ---------------------------------------------------------------- public shop

async function publicProducts(env) {
  const base = { configured: squareReady(env), shipping_fee_cents: shippingCents(env), card: cardForm(env) };
  if (!base.configured) return json({ ...base, products: [] }, 200, { "Cache-Control": "no-store" });
  let catalog;
  try { catalog = await loadCatalog(env); }
  catch { return json({ ...base, products: [], error: "The shop couldn't load. Please try again soon." }, 503); }
  const held = await heldByVariation(env);
  const pre = await activePreorders(env);
  const products = catalog.items.map(it => ({
    id: it.id, name: it.name, description: it.description, category: it.category, image: it.image,
    ...(pre[it.id] ? { preorder: { until: pre[it.id].until, ready: pre[it.id].ready } } : {}),
    variations: it.variations.map(v => ({ id: v.id, name: v.name, price_cents: v.price_cents, available: available(v, held, pre[it.id]) })),
  }));
  return json({ ...base, products }, 200, { "Cache-Control": "no-store" });
}

// Checks a cart against Square's latest prices and stock.
// Returns { items, subtotal, ship, fee }, or { error } with the response to send.
async function readCart(env, body) {
  const wanted = new Map();
  for (const line of Array.isArray(body.items) ? body.items.slice(0, MAX_CART_LINES) : []) {
    const id = String(line && line.variation_id || "");
    const qty = parseInt(line && line.qty, 10);
    if (!id || !(qty > 0)) continue;
    wanted.set(id, Math.min((wanted.get(id) || 0) + qty, MAX_QTY));
  }
  if (!wanted.size) return { error: json({ error: "Your cart is empty." }, 400) };
  const ship = body.fulfillment === "ship";
  const fee = shippingCents(env);
  if (ship && fee === null) return { error: json({ error: "Shipping isn't available online. Please choose pickup or call us." }, 400) };

  // Check against Square's latest stock, not the cached list
  let catalog;
  try { catalog = await loadCatalog(env, true); }
  catch { return { error: json({ error: "Checkout couldn't start. Please try again or call 315-773-3758." }, 502) }; }
  const byId = new Map();
  for (const it of catalog.items) for (const v of it.variations) byId.set(v.id, { item: it, v });
  const held = await heldByVariation(env);
  const pre = await activePreorders(env);

  const items = [];
  for (const [id, qty] of wanted) {
    const hit = byId.get(id);
    if (!hit) return { error: json({ error: "Something in your cart isn't available anymore. Please remove it and try again." }, 409) };
    const label = hit.item.name + (hit.item.variations.length > 1 && hit.v.name ? ` (${hit.v.name})` : "");
    const preorder = !!pre[hit.item.id];
    const left = available(hit.v, held, preorder);
    if (left !== null && left < qty) {
      return { error: json({ error: left > 0 ? `Only ${left} left of ${label}.` : `Sorry, ${label} just sold out.` }, 409) };
    }
    items.push({ variation_id: id, name: label, qty, price_cents: hit.v.price_cents,
                 ...(preorder ? { preorder: true, ready: pre[hit.item.id].ready || "" } : {}) });
  }
  const subtotal = items.reduce((s, l) => s + l.price_cents * l.qty, 0);
  return { items, subtotal, ship, fee };
}

async function checkout(request, env, url) {
  if (!squareReady(env)) {
    return json({ error: "Online checkout isn't set up yet. Please call 315-773-3758 to order." }, 503);
  }
  const cart = await readCart(env, await readJson(request));
  if (cart.error) return cart.error;
  const { items, subtotal, ship, fee } = cart;

  const pending = await env.DB.prepare(
    `INSERT INTO shop_orders (kind, items, subtotal_cents, fulfillment) VALUES ('shop', ?, ?, ?) RETURNING id`
  ).bind(JSON.stringify(items), subtotal, ship ? "ship" : "pickup").first();

  const res = await squareCall(env, "POST", "/v2/online-checkout/payment-links", {
    idempotency_key: `wp-shop-${pending.id}-${crypto.randomUUID()}`,
    payment_note: `Website order WP-${pending.id} · ${ship ? "Ship" : "Pick up at shop"}`,
    order: {
      location_id: env.SQUARE_LOCATION_ID,
      reference_id: `WP-${pending.id}`,
      line_items: items.map(l => ({ catalog_object_id: l.variation_id, quantity: String(l.qty) })),
      pricing_options: { auto_apply_taxes: true, auto_apply_discounts: true },
    },
    checkout_options: {
      redirect_url: `${url.origin}/shop.html?thanks=WP-${pending.id}`,
      ask_for_shipping_address: ship,
      ...(ship ? { shipping_fee: { name: "Shipping", charge: { amount: fee, currency: "USD" } } } : {}),
    },
  });
  return finishPaymentLink(env, res, pending.id);
}

// ---------------------------------------------------------------- paying on our page

// What the shop page needs to show Square's card form (all public values)
function cardForm(env) {
  if (!squareReady(env) || !env.SQUARE_APPLICATION_ID) return null;
  return {
    application_id: env.SQUARE_APPLICATION_ID,
    location_id: env.SQUARE_LOCATION_ID,
    sdk: env.SQUARE_ENVIRONMENT === "sandbox"
      ? "https://sandbox.web.squarecdn.com/v1/square.js" : "https://web.squarecdn.com/v1/square.js",
  };
}

// A Square order for a cart: items by catalog id (so Square lowers its stock),
// shipping as a service charge, taxes from the items' settings in Square, and,
// when we know the buyer, a pickup or shipment so it shows in Square's Orders.
function squareOrder(env, ref, cart, buyer) {
  const order = {
    location_id: env.SQUARE_LOCATION_ID,
    reference_id: ref,
    line_items: cart.items.map(l => ({ catalog_object_id: l.variation_id, quantity: String(l.qty),
                                       ...(l.preorder ? { note: `Pre-order${l.ready ? ": " + l.ready : ""}`.slice(0, 2000) } : {}) })),
    pricing_options: { auto_apply_taxes: true, auto_apply_discounts: true },
  };
  if (cart.ship) {
    order.service_charges = [{
      name: "Shipping", amount_money: { amount: cart.fee, currency: "USD" },
      calculation_phase: "SUBTOTAL_PHASE", taxable: false,
    }];
  }
  if (buyer) {
    const recipient = { display_name: buyer.name, email_address: buyer.email, ...(buyer.phone ? { phone_number: buyer.phone } : {}) };
    order.fulfillments = [cart.ship
      ? { type: "SHIPMENT", state: "PROPOSED", shipment_details: { recipient: { ...recipient, address: buyer.address } } }
      : { type: "PICKUP", state: "PROPOSED", pickup_details: { recipient, schedule_type: "ASAP", note: `Website order ${ref}` } }];
  }
  return order;
}

// Subtotal, shipping, tax and total for the cart, worked out by Square
async function quote(request, env) {
  if (!squareReady(env)) return json({ error: "Online checkout isn't set up yet." }, 503);
  const cart = await readCart(env, await readJson(request));
  if (cart.error) return cart.error;
  const r = await squareCall(env, "POST", "/v2/orders/calculate", { order: squareOrder(env, "quote", cart) });
  if (!r.ok || !r.data.order) {
    console.error("Square calculate failed", r.status, JSON.stringify(r.data));
    return json({ error: "We couldn't total your order. Please try again." }, 502);
  }
  const o = r.data.order;
  return json({
    subtotal_cents: cart.subtotal,
    shipping_cents: Number(o.total_service_charge_money?.amount) || 0,
    tax_cents: Number(o.total_tax_money?.amount) || 0,
    total_cents: Number(o.total_money?.amount) || 0,
  }, 200, { "Cache-Control": "no-store" });
}

// The buyer's details from the checkout form, or an error message
function readBuyer(b, ship) {
  const t = (v, n = 120) => String(v || "").trim().slice(0, n);
  const buyer = { name: t(b.name), email: t(b.email), phone: t(b.phone, 30) };
  if (!buyer.name) return { error: "Please add your name." };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(buyer.email)) return { error: "Please add a valid email for your receipt." };
  if (buyer.phone.replace(/\D/g, "").length < 7) return { error: "Please add a phone number in case we have a question about your order." };
  if (ship) {
    const a = b.address || {};
    buyer.address = {
      address_line_1: t(a.line1), address_line_2: t(a.line2), locality: t(a.city, 60),
      administrative_district_level_1: t(a.state, 30), postal_code: t(a.zip, 12), country: "US",
    };
    if (!buyer.address.address_line_1 || !buyer.address.locality || !buyer.address.administrative_district_level_1 || !buyer.address.postal_code) {
      return { error: "Please fill in the whole shipping address." };
    }
    if (!buyer.address.address_line_2) delete buyer.address.address_line_2;
  }
  return { buyer };
}

const shipText = (name, a) => a ? [name, a.address_line_1, a.address_line_2,
  [a.locality, a.administrative_district_level_1, a.postal_code].filter(Boolean).join(" ")].filter(Boolean).join("\n") : null;

// Plain words for Square's card errors
function cardError(data) {
  const code = ((data && data.errors) || [])[0]?.code || "";
  const words = {
    CARD_DECLINED: "Your card was declined. Please try another card.",
    GENERIC_DECLINE: "Your card was declined. Please try another card.",
    INSUFFICIENT_FUNDS: "Your card was declined for insufficient funds.",
    CVV_FAILURE: "The security code (CVV) didn't match. Please check it and try again.",
    ADDRESS_VERIFICATION_FAILURE: "The ZIP code didn't match your card. Please check it and try again.",
    INVALID_EXPIRATION: "The card's expiration date isn't right. Please check it.",
    INVALID_CARD: "That card number isn't valid. Please check it.",
    CARD_EXPIRED: "That card has expired. Please use another card.",
    TRANSACTION_LIMIT: "Your card's limit was reached. Please try another card.",
    CARD_DECLINED_VERIFICATION_REQUIRED: "Your bank needs to verify this payment. Please try again.",
  };
  return words[code] || "The payment didn't go through. Please check your card and try again, or call 315-773-3758.";
}

// Pay for a cart with the card the customer typed into Square's form on our page
async function pay(request, env, ctx) {
  if (!cardForm(env)) return json({ error: "Card payments aren't set up yet. Please call 315-773-3758." }, 503);
  const b = await readJson(request);
  const sourceId = String(b.source_id || "");
  if (!sourceId) return json({ error: "Please enter your card details." }, 400);
  const { buyer, error } = readBuyer(b, b.fulfillment === "ship");
  if (error) return json({ error }, 400);
  const cart = await readCart(env, b);
  if (cart.error) return cart.error;

  const pending = await env.DB.prepare(
    `INSERT INTO shop_orders (kind, items, subtotal_cents, fulfillment, buyer_name, buyer_email, buyer_phone, ship_to)
       VALUES ('shop', ?, ?, ?, ?, ?, ?, ?) RETURNING id`
  ).bind(JSON.stringify(cart.items), cart.subtotal, cart.ship ? "ship" : "pickup", buyer.name, buyer.email,
         buyer.phone || null, cart.ship ? shipText(buyer.name, buyer.address) : null).first();
  const ref = `WP-${pending.id}`;
  const fail = async (status, message) => {
    await env.DB.prepare(`UPDATE shop_orders SET status = 'failed' WHERE id = ?`).bind(pending.id).run();
    return json({ error: message }, status);
  };

  const made = await squareCall(env, "POST", "/v2/orders", {
    idempotency_key: `wp-order-${pending.id}`, order: squareOrder(env, ref, cart, buyer),
  });
  if (!made.ok || !made.data.order) {
    console.error("Square order failed", made.status, JSON.stringify(made.data));
    return fail(502, "Checkout couldn't start. Please try again or call 315-773-3758.");
  }
  const order = made.data.order;
  await env.DB.prepare(`UPDATE shop_orders SET square_order_id = ? WHERE id = ?`).bind(order.id, pending.id).run();

  const paid = await squareCall(env, "POST", "/v2/payments", {
    source_id: sourceId,
    idempotency_key: `wp-pay-${pending.id}`,
    amount_money: order.total_money,
    order_id: order.id,
    location_id: env.SQUARE_LOCATION_ID,
    autocomplete: true,
    reference_id: ref,
    note: `Website order ${ref} · ${cart.ship ? "Ship" : "Pick up at shop"}`,
    buyer_email_address: buyer.email,
    ...(cart.ship ? { shipping_address: buyer.address } : {}),
    ...(b.verification_token ? { verification_token: String(b.verification_token) } : {}),
  });
  const payment = paid.data && paid.data.payment;
  if (!paid.ok || !payment || !["COMPLETED", "APPROVED"].includes(payment.status)) {
    console.error("Square payment failed", paid.status, JSON.stringify(paid.data));
    return fail(402, cardError(paid.data));
  }
  await env.DB.prepare(
    `UPDATE shop_orders SET status = 'paid', paid_at = datetime('now'), square_payment_id = ?, paid_cents = ? WHERE id = ?`
  ).bind(payment.id, Number(payment.total_money?.amount) || Number(order.total_money?.amount) || null, pending.id).run();
  await forgetCatalog(env);
  return json({ ok: true, ref, total_cents: Number(order.total_money?.amount) || 0, receipt_url: payment.receipt_url || null });
}

async function finishPaymentLink(env, res, id) {
  if (!res.ok || !res.data.payment_link) {
    console.error("Square payment link failed", res.status, JSON.stringify(res.data));
    await env.DB.prepare(`UPDATE shop_orders SET status = 'failed' WHERE id = ?`).bind(id).run();
    return json({ error: "Checkout couldn't start. Please try again or call 315-773-3758." }, 502);
  }
  const link = res.data.payment_link;
  await env.DB.prepare(`UPDATE shop_orders SET square_order_id = ? WHERE id = ?`).bind(link.order_id, id).run();
  return json({ url: link.url });
}

// ---------------------------------------------------------------- Square notices

// Square tells us when payments complete and when items or stock change.
// Verify it really came from Square before trusting anything in it.
async function squareWebhook(request, env) {
  const raw = await request.text();
  const signature = request.headers.get("x-square-hmacsha256-signature") || "";
  const notificationUrl = env.SQUARE_WEBHOOK_URL || request.url;
  if (!env.SQUARE_WEBHOOK_SIGNATURE_KEY ||
      !(await validSquareSignature(env.SQUARE_WEBHOOK_SIGNATURE_KEY, notificationUrl, raw, signature))) {
    return json({ error: "Invalid signature" }, 401);
  }
  let event;
  try { event = JSON.parse(raw); } catch { return json({ error: "Bad JSON" }, 400); }
  await kvPut(env, "last_webhook", { at: Date.now(), type: event.type || "" }, 0);

  const type = String(event.type || "");
  if (type.startsWith("inventory.") || type.startsWith("catalog.")) {
    await forgetCatalog(env);               // the shop shows the change right away
    return json({ ok: true });
  }

  const payment = event?.data?.object?.payment;
  if (!payment || payment.status !== "COMPLETED" || !payment.order_id) return json({ ok: true });
  const order = await env.DB.prepare(`SELECT id FROM shop_orders WHERE square_order_id = ?`).bind(payment.order_id).first();
  if (!order) return json({ ok: true });   // not from the website (e.g. an in-store sale)

  // Square lowers its own stock for the items sold; this just records the sale.
  const a = payment.shipping_address || payment.billing_address || {};
  const name = [a.first_name, a.last_name].filter(Boolean).join(" ");
  const shipTo = payment.shipping_address
    ? [name, a.address_line_1, a.address_line_2, [a.locality, a.administrative_district_level_1, a.postal_code].filter(Boolean).join(" ")]
        .filter(Boolean).join("\n")
    : null;
  await env.DB.prepare(
    `UPDATE shop_orders SET status = 'paid', paid_at = COALESCE(paid_at, datetime('now')), square_payment_id = ?,
            paid_cents = ?, buyer_email = COALESCE(?, buyer_email), buyer_name = COALESCE(buyer_name, ?),
            buyer_phone = COALESCE(?, buyer_phone), ship_to = COALESCE(?, ship_to)
      WHERE id = ?`
  ).bind(payment.id || null, Number(payment.total_money?.amount) || null, payment.buyer_email_address || null,
         name || null, payment.buyer_phone_number || null, shipTo, order.id).run();
  await forgetCatalog(env);
  return json({ ok: true });
}

async function validSquareSignature(key, notificationUrl, body, signature) {
  const mac = await hmac(key, notificationUrl + body);
  const expected = btoa(String.fromCharCode(...new Uint8Array(mac)));
  return timingSafeEqual(expected, signature);
}

async function squareCall(env, method, path, payload) {
  const base = env.SQUARE_API_BASE ||
    (env.SQUARE_ENVIRONMENT === "sandbox" ? "https://connect.squareupsandbox.com" : "https://connect.squareup.com");
  const r = await fetch(base + path, {
    method,
    headers: {
      "Authorization": `Bearer ${env.SQUARE_ACCESS_TOKEN}`,
      "Square-Version": SQUARE_VERSION,
      "Content-Type": "application/json",
    },
    ...(payload ? { body: JSON.stringify(payload) } : {}),
  });
  let data = {};
  try { data = await r.json(); } catch {}
  return { ok: r.ok, status: r.status, data };
}
// Same, but throws with Square's own message when the call fails
async function squareOk(env, method, path, payload) {
  const r = await squareCall(env, method, path, payload);
  if (!r.ok) {
    const e = (r.data.errors || [])[0] || {};
    throw new Error(`Square ${r.status}: ${e.detail || e.code || "request failed"}`);
  }
  return r.data;
}

// ---------------------------------------------------------------- discount & referral codes
// The shop makes codes on the admin page (Codes tab). A customer types one on the order form,
// or arrives by a code's link (?code=…). The code goes with the order and at the top of the
// shopVOX lead, and Kat takes the discount off when she prices the job.
const cleanCode = v => String(v || "").toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 30);
async function checkCode(env, raw) {
  const code = cleanCode(raw);
  if (!code) return { error: "Type a code first." };
  const c = await env.DB.prepare(`SELECT * FROM promo_codes WHERE code = ?`).bind(code).first();
  if (!c || !c.active) return { error: "That code isn't one we know. Check the spelling, or leave it blank." };
  if (c.ends && c.ends < todayNY()) return { error: "Sorry, that code has ended." };
  if (c.max_uses > 0) {
    const used = await env.DB.prepare(`SELECT COUNT(*) AS n FROM requests WHERE promo = ?`).bind(code).first();
    if (used.n >= c.max_uses) return { error: "Sorry, that code has been used up." };
  }
  return { ok: true, code: c.code, offer: c.offer, who: c.who };
}
async function publicCode(env, raw) {
  const r = await checkCode(env, raw);
  return json(r.ok ? { ok: true, code: r.code, offer: r.offer, who: r.who } : { error: r.error }, r.ok ? 200 : 404, { "Cache-Control": "no-store" });
}
async function listCodes(env) {
  const { results: codes } = await env.DB.prepare(`SELECT * FROM promo_codes ORDER BY active DESC, created_at DESC`).all();
  const { results: uses } = await env.DB.prepare(
    `SELECT promo, id, ref, name, type, created_at FROM requests WHERE promo != '' AND promo NOT LIKE '% (not valid)' ORDER BY id DESC`).all();
  return json({ today: todayNY(), codes: codes.map(c => { const mine = uses.filter(u => u.promo === c.code);
    return { ...c, uses: mine.length, orders: mine.slice(0, 25).map(({ promo, ...o }) => o) }; }) }, 200, { "Cache-Control": "no-store" });
}
async function saveCode(request, env, id) {
  const b = await readJson(request);
  const code = cleanCode(b.code);
  if (code.length < 3) return json({ error: "Make the code at least 3 letters or numbers." }, 400);
  const ends = /^\d{4}-\d{2}-\d{2}$/.test(b.ends || "") ? b.ends : "";
  const vals = [code, cleanText(b.offer, 80), cleanText(b.who, 80), cleanText(b.notes, 300), b.active === false ? 0 : 1, ends, Math.max(0, parseInt(b.max_uses, 10) || 0)];
  const clash = await env.DB.prepare(`SELECT id FROM promo_codes WHERE code = ? AND id != ?`).bind(code, id).first();
  if (clash) return json({ error: `There's already a code ${code}.` }, 409);
  if (id) await env.DB.prepare(`UPDATE promo_codes SET code = ?, offer = ?, who = ?, notes = ?, active = ?, ends = ?, max_uses = ? WHERE id = ?`).bind(...vals, id).run();
  else await env.DB.prepare(`INSERT INTO promo_codes (code, offer, who, notes, active, ends, max_uses) VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(...vals).run();
  return listCodes(env);
}

// ---------------------------------------------------------------- order requests

async function saveOrderRequest(request, env, ctx) {
  let form;
  try { form = await request.formData(); } catch { return json({ error: "Couldn't read the form." }, 400); }
  if (form.get("website")) return json({ ok: true });          // hidden field only bots fill in
  const field = (k, max = 200) => String(form.get(k) || "").trim().slice(0, max);
  const summary = field("summary", 20000);
  const ref = field("ref", 40);
  if (!summary || !ref) return json({ error: "The order was empty." }, 400);
  // The same order sent twice (a retry, a double tap, a refresh while sending): keep the first
  const already = await env.DB.prepare(`SELECT id, shopvox_id FROM requests WHERE ref = ?`).bind(ref).first();
  if (already) return json({ ok: true, id: already.id, ref, duplicate: true, ...(form.get("test") === "1" ? { shopvox: { ok: !!already.shopvox_id, id: already.shopvox_id } } : {}) });

  const files = form.getAll("photos").filter(f => f && typeof f === "object" && f.size > 0);
  if (files.length > MAX_REQUEST_FILES) return json({ error: `Please send ${MAX_REQUEST_FILES} files or fewer.` }, 413);
  if (files.reduce((n, f) => n + f.size, 0) > MAX_REQUEST_TOTAL_BYTES) return json({ error: "Those files are too large all together. Please send fewer, or call us." }, 413);
  for (const f of files) {
    if (f.size > MAX_REQUEST_FILE_BYTES) return json({ error: `"${f.name}" is too large (over 15 MB). Please send a smaller copy.` }, 413);
    if (!/^(image\/(jpeg|png|webp|gif|heic|heif)|application\/pdf)$/.test(f.type)) {
      return json({ error: `"${f.name}" isn't a photo or PDF.` }, 415);
    }
  }

  // A discount or referral code: kept as the code when it's good, else as typed with "(not valid)"
  const typed = cleanCode(field("promo", 40));
  const promo = !typed ? "" : (await checkCode(env, typed)).ok ? typed : `${typed} (not valid)`;
  const row = await env.DB.prepare(
    `INSERT INTO requests (ref, type, name, email, phone, needed_by, fulfill, summary, unit, promo)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
  ).bind(ref, field("type", 80), field("name"), field("email"), field("phone", 40),
         field("needed_by", 40), field("fulfill", 80), summary, field("unit", 120), promo).first();
  for (const f of files) await saveRequestFile(env, row.id, f);
  // Copy it into shopVOX as a sales lead (after the customer gets their reply)
  const origin = new URL(request.url).origin;
  // A test order from the admin page waits for shopVOX so the result shows right away
  if (form.get("test") === "1" && await isAdmin(request, env)) {
    const sv = shopvoxReady(env) ? await pushRequestToShopvox(env, row.id, origin) : { error: "shopVOX isn't set up (see Setup)." };
    return json({ ok: true, id: row.id, ref, shopvox: sv });
  }
  if (shopvoxReady(env) && ctx && await webLeadsOn(env)) ctx.waitUntil(pushRequestToShopvox(env, row.id, origin).catch(e => console.error("shopVOX failed", e)));
  return json({ ok: true, id: row.id });
}

async function listRequests(env) {
  const { results } = await env.DB.prepare(
    `SELECT r.*, (SELECT json_group_array(json_object('id', f.id, 'name', f.name, 'mime', f.mime))
                    FROM request_files f WHERE f.request_id = r.id) AS files
       FROM requests r ORDER BY r.id DESC LIMIT 500`
  ).all();
  for (const r of results) r.files = JSON.parse(r.files || "[]");
  return json({ requests: results, statuses: REQUEST_STATUSES }, 200, { "Cache-Control": "no-store" });
}

async function updateRequest(request, env, id) {
  const b = await readJson(request);
  const sets = [], vals = [];
  if (b.status !== undefined) {
    if (!REQUEST_STATUSES.includes(b.status)) return json({ error: "Unknown status." }, 400);
    sets.push("status = ?"); vals.push(b.status);
  }
  if (b.note !== undefined) { sets.push("note = ?"); vals.push(String(b.note).slice(0, 4000)); }
  if (b.needed_by !== undefined) { sets.push("needed_by = ?"); vals.push(String(b.needed_by).slice(0, 40)); }
  if (!sets.length) return json({ error: "Nothing to change." }, 400);
  const r = await env.DB.prepare(`UPDATE requests SET ${sets.join(", ")} WHERE id = ?`).bind(...vals, id).run();
  if (!r.meta.changes) return json({ error: "Request not found." }, 404);
  return json({ ok: true });
}

async function deleteRequest(env, id) {
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM request_file_parts WHERE file_id IN (SELECT id FROM request_files WHERE request_id = ?)`).bind(id),
    env.DB.prepare(`DELETE FROM request_files WHERE request_id = ?`).bind(id),
    env.DB.prepare(`DELETE FROM requests WHERE id = ?`).bind(id),
  ]);
  return json({ ok: true });
}

// A customer's file, kept whole (no shrinking): first part in request_files, the rest in parts
async function saveRequestFile(env, requestId, file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const row = await env.DB.prepare(
    `INSERT INTO request_files (request_id, name, mime, data, share_key) VALUES (?, ?, ?, ?, ?) RETURNING id`
  ).bind(requestId, String(file.name).slice(0, 120), file.type, bytes.slice(0, FILE_PART_BYTES), randomKey()).first();
  for (let at = FILE_PART_BYTES, i = 1; at < bytes.length; at += FILE_PART_BYTES, i++) {
    await env.DB.prepare(`INSERT INTO request_file_parts (file_id, idx, data) VALUES (?, ?, ?)`).bind(row.id, i, bytes.slice(at, at + FILE_PART_BYTES)).run();
  }
  return row.id;
}
async function fileBytes(env, id, first) {
  const { results } = await env.DB.prepare(`SELECT data FROM request_file_parts WHERE file_id = ? ORDER BY idx`).bind(id).all();
  const parts = [new Uint8Array(first), ...results.map(r => new Uint8Array(r.data))];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

async function serveRequestFile(env, id) {
  const f = await env.DB.prepare(`SELECT name, mime, data FROM request_files WHERE id = ?`).bind(id).first();
  if (!f) return new Response("Not found", { status: 404 });
  return new Response(await fileBytes(env, id, f.data), {
    headers: {
      "Content-Type": f.mime,
      "Content-Disposition": `inline; filename="${f.name.replace(/["\\\r\n]/g, "")}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// ---------------------------------------------------------------- admin

async function login(request, env) {
  if (!env.ADMIN_PASSWORD) return json({ error: "Admin password isn't set up yet (ADMIN_PASSWORD)." }, 503);
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  const since = Date.now() - 15 * 60_000;
  const fails = await env.DB.prepare(`SELECT COUNT(*) AS n FROM login_fails WHERE ip = ? AND at > ?`).bind(ip, since).first();
  if (fails.n >= LOGIN_TRIES) return json({ error: "Too many tries. Please wait 15 minutes." }, 429);

  const body = await readJson(request);
  await new Promise(r => setTimeout(r, 300));     // small delay makes password guessing slower
  if (!timingSafeEqual(String(body.password || ""), env.ADMIN_PASSWORD)) {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO login_fails (ip, at) VALUES (?, ?)`).bind(ip, Date.now()),
      env.DB.prepare(`DELETE FROM login_fails WHERE at < ?`).bind(Date.now() - 86400_000),
    ]);
    return json({ error: "That password isn't right." }, 401);
  }
  await env.DB.prepare(`DELETE FROM login_fails WHERE ip = ?`).bind(ip).run();
  const expires = Date.now() + SESSION_DAYS * 86400_000;
  const token = `${expires}.${await sign(env, String(expires))}`;
  return json({ ok: true }, 200, {
    "Set-Cookie": `wp_admin=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}`,
  });
}

function logout() {
  return json({ ok: true }, 200, { "Set-Cookie": "wp_admin=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0" });
}

async function isAdmin(request, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const cookie = request.headers.get("Cookie") || "";
  const m = cookie.match(/(?:^|;\s*)wp_admin=(\d+)\.([A-Za-z0-9_-]+)/);
  if (!m || +m[1] < Date.now()) return false;
  return timingSafeEqual(await sign(env, m[1]), m[2]);
}

async function sign(env, value) {
  const mac = await hmac("wp-admin-session:" + env.ADMIN_PASSWORD, value);
  return btoa(String.fromCharCode(...new Uint8Array(mac))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Setup checklist for the admin page: what's connected and what's missing
async function setupStatus(request, env, url) {
  const checks = [];
  const add = (key, ok, text) => checks.push({ key, ok, text });
  const sandbox = env.SQUARE_ENVIRONMENT === "sandbox";
  add("password", true, "Admin password is set.");
  add("token", !!env.SQUARE_ACCESS_TOKEN, env.SQUARE_ACCESS_TOKEN
    ? `Square access token is set (${sandbox ? "sandbox, for testing" : "live payments"}).`
    : "Add the Square access token (SQUARE_ACCESS_TOKEN).");
  if (!env.SQUARE_LOCATION_ID) {
    add("location", false, "Add the Square location ID (SQUARE_LOCATION_ID).");
  } else if (env.SQUARE_ACCESS_TOKEN) {
    const r = await squareCall(env, "GET", `/v2/locations/${encodeURIComponent(env.SQUARE_LOCATION_ID)}`);
    add("location", r.ok, r.ok
      ? `Connected to Square location "${r.data.location?.name || env.SQUARE_LOCATION_ID}".`
      : `Square didn't accept the token or location ID (${r.status}). Check both.`);
  }
  if (squareReady(env)) {
    try {
      const c = await loadCatalog(env, true);
      add("category", c.category_found, c.category_found
        ? `${c.items.length} item${c.items.length === 1 ? "" : "s"} in the Square category "${shopCategory(env)}".`
        : `Make a category named "${shopCategory(env)}" in Square and add the items to sell online.`);
    } catch (e) {
      add("category", false, `Couldn't read items from Square: ${e.message}`);
    }
  }
  add("card_form", !!env.SQUARE_APPLICATION_ID, env.SQUARE_APPLICATION_ID
    ? "Customers pay by card right on the shop page."
    : "Add the Square Application ID (SQUARE_APPLICATION_ID) so customers can pay on the shop page instead of on Square's.");
  if (!env.SQUARE_APPLICATION_ID) {
    add("webhook_key", !!env.SQUARE_WEBHOOK_SIGNATURE_KEY, env.SQUARE_WEBHOOK_SIGNATURE_KEY
      ? "Square webhook signature key is set."
      : "Add the webhook signature key (SQUARE_WEBHOOK_SIGNATURE_KEY) so paid orders show up here.");
    const last = await kvGet(env, "last_webhook");
    add("webhook_seen", !!last, last
      ? `Last notice from Square: ${new Date(last.value.at).toISOString().slice(0, 16).replace("T", " ")} UTC (${last.value.type}).`
      : `No notices from Square yet. Webhook URL: ${env.SQUARE_WEBHOOK_URL || url.origin + "/api/square-webhook"}`);
  }
  const used = await env.DB.prepare(
    `SELECT (SELECT COALESCE(SUM(length(data)), 0) FROM request_files) + (SELECT COALESCE(SUM(length(data)), 0) FROM request_file_parts)
          + (SELECT COALESCE(SUM(length(full) + length(small)), 0) FROM site_photos) AS n`).first();
  const gb = used.n / 1e9;
  add("storage", gb < 4, `Photo storage: ${gb < 0.1 ? Math.round(used.n / 1e6) + " MB" : gb.toFixed(2) + " GB"} used of the free 5 GB.` +
    (gb >= 4 ? " Getting full: delete old orders you no longer need from Order Backup." : ""));
  if (shopvoxReady(env)) {
    const last = await kvGet(env, "shopvox_last");
    add("shopvox", !last || last.value.ok, !last
      ? "shopVOX is connected: new website orders become Sales Leads there. Press Test shopVOX to check it."
      : last.value.ok ? "shopVOX is connected: new website orders become Sales Leads there."
                      : `shopVOX didn't accept the Account ID or token (${last.value.status}). Check both in Cloudflare.`);
  } else {
    // Say exactly what's missing, and spot names that are close but not quite right
    const missing = ["SHOPVOX_ACCOUNT_ID", "SHOPVOX_API_TOKEN"].filter(k => !env[k]);
    const near = Object.keys(env).filter(k => /shop.?vox/i.test(k) && !["SHOPVOX_ACCOUNT_ID", "SHOPVOX_API_TOKEN", "SHOPVOX_PIPELINE", "SHOPVOX_API_BASE"].includes(k));
    add("shopvox", false, `shopVOX isn't connected: the site can't find ${missing.join(" or ")}.` +
      (near.length ? ` It does see ${near.map(k => `"${k}"`).join(", ")}: rename ${near.length > 1 ? "them" : "it"} to exactly ${missing.join(" / ")}.` : "") +
      " Add them in Cloudflare → whimsical-pig → Settings → Variables and Secrets (the token as a Secret), then deploy again.");
  }
  const fee = shippingCents(env);
  add("shipping", true, fee === null ? "Shop orders are pick up only (set SHIPPING_FEE to offer shipping)."
                                     : `Shipping is offered for $${(fee / 100).toFixed(2)}.`);
  return json({
    checks,
    dashboard: sandbox ? "https://squareupsandbox.com/dashboard" : "https://app.squareup.com/dashboard",
    category: shopCategory(env),
    shopvox: shopvoxReady(env),
    preview: !!env.PREVIEW, releases: !!(env.PREVIEW && env.GITHUB_TOKEN),
  }, 200, { "Cache-Control": "no-store" });
}

async function adminProducts(env, url) {
  if (!squareReady(env)) return json({ configured: false, items: [] });
  let catalog;
  try { catalog = await loadCatalog(env, url.searchParams.has("fresh")); }
  catch (e) { return json({ error: `Couldn't read items from Square: ${e.message}` }, 502); }
  const held = await heldByVariation(env);
  const items = catalog.items.map(it => ({
    ...it, variations: it.variations.map(v => ({ ...v, held: held[v.id] || 0, available: available(v, held) })),
  }));
  return json({ configured: true, category_found: catalog.category_found, category: shopCategory(env),
                stale: !!catalog.stale, items }, 200, { "Cache-Control": "no-store" });
}

// Set the in-stock count for one shop item in Square
async function setStock(request, env) {
  if (!squareReady(env)) return json({ error: "Square isn't connected yet." }, 503);
  const b = await readJson(request);
  const id = String(b.variation_id || "");
  const count = parseInt(b.count, 10);
  if (!Number.isInteger(count) || count < 0 || count > 100000) return json({ error: "Enter a count of 0 or more." }, 400);
  const catalog = await loadCatalog(env);
  const known = catalog.items.some(it => it.variations.some(v => v.id === id && v.tracked));
  if (!known) return json({ error: "Turn on stock tracking for this item in Square first." }, 400);
  const r = await squareCall(env, "POST", "/v2/inventory/changes/batch-create", {
    idempotency_key: crypto.randomUUID(),
    changes: [{
      type: "PHYSICAL_COUNT",
      physical_count: {
        catalog_object_id: id, location_id: env.SQUARE_LOCATION_ID, state: "IN_STOCK",
        quantity: String(count), occurred_at: new Date().toISOString(),
      },
    }],
  });
  if (!r.ok) {
    const e = (r.data.errors || [])[0] || {};
    return json({ error: `Square didn't save it: ${e.detail || r.status}` }, 502);
  }
  await forgetCatalog(env);
  return json({ ok: true });
}

// ---------------------------------------------------------------- items (admin)
// The admin page adds and edits items here; they're saved in Square, so the
// register and the website stay the same.

const BIG_SIZE = /^(2|3|4|5)\s?X\s?L$|^X{2,5}L$/i;
const cleanText = (v, n) => String(v ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);

async function searchAll(env, body) {
  const objects = [], related = [];
  let cursor;
  do {
    const page = await squareOk(env, "POST", "/v2/catalog/search", { ...body, ...(cursor ? { cursor } : {}) });
    objects.push(...(page.objects || []));
    related.push(...(page.related_objects || []));
    cursor = page.cursor;
  } while (cursor);
  return { objects, related };
}

// The Square category that puts items on the website, made if it's missing
async function websiteCategoryId(env, make) {
  const found = await squareOk(env, "POST", "/v2/catalog/search", {
    object_types: ["CATEGORY"], query: { exact_query: { attribute_name: "name", attribute_value: shopCategory(env) } },
  });
  const hit = (found.objects || []).find(o => !o.is_deleted && ((o.category_data || {}).name || "").toLowerCase() === shopCategory(env).toLowerCase());
  if (hit || !make) return hit ? hit.id : null;
  const made = await squareOk(env, "POST", "/v2/catalog/object", {
    idempotency_key: crypto.randomUUID(),
    object: { type: "CATEGORY", id: "#website", category_data: { name: shopCategory(env) } },
  });
  return made.catalog_object.id;
}

// Everything in Square (not only what's online), for the admin page
async function adminCatalog(env) {
  if (!squareReady(env)) return json({ configured: false, items: [] });
  try {
    const [{ objects, related }, cats, taxes] = await Promise.all([
      searchAll(env, { object_types: ["ITEM"], include_related_objects: true, limit: 200 }),
      searchAll(env, { object_types: ["CATEGORY"], limit: 1000 }),
      searchAll(env, { object_types: ["TAX"], limit: 1000 }),
    ]);
    const names = {};
    for (const o of [...related, ...cats.objects]) {
      if (o.type === "CATEGORY") names[o.id] = (o.category_data || {}).name;
      if (o.type === "IMAGE") names[o.id] = (o.image_data || {}).url;
    }
    const website = cats.objects.find(c => ((c.category_data || {}).name || "").toLowerCase() === shopCategory(env).toLowerCase());
    const items = objects.filter(o => !o.is_deleted && !(o.item_data || {}).is_archived).map(o => {
      const d = o.item_data || {};
      const catIds = (d.categories || []).map(c => c.id);
      return {
        id: o.id, name: d.name || "Item", description: (d.description_plaintext || d.description || "").trim(),
        image: names[(d.image_ids || [])[0]] || null,
        online: !!website && catIds.includes(website.id),
        categories: catIds.filter(id => !website || id !== website.id).map(id => ({ id, name: names[id] || "" })),
        tax_ids: d.tax_ids || [],
        variations: (d.variations || []).filter(v => !v.is_deleted).map(v => {
          const vd = v.item_variation_data || {};
          const over = (vd.location_overrides || []).find(x => x.location_id === env.SQUARE_LOCATION_ID) || {};
          return { id: v.id, name: vd.name || "", price_cents: vd.price_money ? Number(vd.price_money.amount) : null,
                   tracked: over.track_inventory ?? !!vd.track_inventory, stock: null };
        }),
      };
    });
    const counts = await stockCounts(env, items.flatMap(it => it.variations.filter(v => v.tracked).map(v => v.id)));
    for (const it of items) for (const v of it.variations) if (v.tracked) v.stock = counts[v.id] ?? 0;
    items.sort((a, b) => a.name.localeCompare(b.name));
    const held = await heldByVariation(env);
    for (const it of items) for (const v of it.variations) v.held = held[v.id] || 0;
    const pre = await allPreorders(env);
    for (const it of items) it.preorder = pre[it.id] ? { ...pre[it.id], active: preorderActive(pre[it.id]) } : null;
    return json({
      configured: true, website_category: shopCategory(env), items, low_stock: lowStockLevel(env),
      categories: cats.objects.filter(c => !c.is_deleted && (!website || c.id !== website.id))
        .map(c => ({ id: c.id, name: (c.category_data || {}).name || "" })).sort((a, b) => a.name.localeCompare(b.name)),
      taxes: taxes.objects.filter(t => !t.is_deleted && (t.tax_data || {}).enabled !== false)
        .map(t => ({ id: t.id, name: t.tax_data.name, percentage: t.tax_data.percentage, inclusive: t.tax_data.inclusion_type === "INCLUSIVE" })),
    }, 200, { "Cache-Control": "no-store" });
  } catch (e) {
    return json({ error: `Couldn't read items from Square: ${e.message}` }, 502);
  }
}

// Read and check the add / edit item form
function readItemForm(b, creating) {
  const out = {};
  if (creating || b.name !== undefined) {
    out.name = cleanText(b.name, 120);
    if (!out.name) return { error: "Give the item a name." };
  }
  if (b.description !== undefined) out.description = cleanText(b.description, 1000);
  const money = (v, label) => {
    if (v === undefined || v === null || v === "") return null;
    const c = Math.round(Number(String(v).replace(/[$,\s]/g, "")) * 100);
    if (!Number.isFinite(c) || c < 50 || c > 1000000) throw new Error(`Enter ${label} of at least $0.50.`);
    return c;
  };
  try {
    out.price = money(b.price, "a price");
    out.big_price = money(b.big_price, "a 2XL-and-up price");
  } catch (e) { return { error: e.message }; }
  if (creating && out.price === null && !b.price_at_register) return { error: "Enter a price, or choose \"price entered at the register\"." };
  if (b.preorder !== undefined && b.preorder && b.preorder.until && !/^\d{4}-\d{2}-\d{2}$/.test(String(b.preorder.until))) {
    return { error: "Pick the last day to pre-order from the calendar." };
  }
  if (creating) {
    const sizes = (Array.isArray(b.sizes) ? b.sizes : []).map(x => cleanText(x, 30)).filter(Boolean);
    out.sizes = [...new Set(sizes)].slice(0, 20);
    if (!out.sizes.length) out.sizes = ["Regular"];
  }
  return { form: out };
}

async function createItem(request, env) {
  if (!squareReady(env)) return json({ error: "Square isn't connected yet." }, 503);
  const b = await readJson(request);
  const { form, error } = readItemForm(b, true);
  if (error) return json({ error }, 400);
  const objects = [];
  let categoryId = cleanText(b.category_id, 64) || null;
  const newCategory = cleanText(b.new_category, 80);
  if (!categoryId && newCategory) {
    categoryId = "#category";
    objects.push({ type: "CATEGORY", id: "#category", category_data: { name: newCategory } });
  }
  const cats = [];
  if (categoryId) cats.push({ id: categoryId });
  if (b.online) cats.push({ id: await websiteCategoryId(env, true) });
  const track = !!b.track;
  objects.push({
    type: "ITEM", id: "#item", present_at_all_locations: true,
    item_data: {
      name: form.name,
      ...(form.description ? { description: form.description } : {}),
      product_type: "REGULAR",
      ...(cats.length ? { categories: cats } : {}),
      ...(categoryId ? { reporting_category: { id: categoryId } } : {}),
      ...(b.tax_id ? { tax_ids: [cleanText(b.tax_id, 64)] } : {}),
      variations: form.sizes.map((size, i) => {
        const cents = BIG_SIZE.test(size) && form.big_price ? form.big_price : form.price;
        return {
          type: "ITEM_VARIATION", id: `#v${i}`, present_at_all_locations: true,
          item_variation_data: {
            item_id: "#item", name: size, track_inventory: track,
            ...(cents ? { pricing_type: "FIXED_PRICING", price_money: { amount: cents, currency: "USD" } } : { pricing_type: "VARIABLE_PRICING" }),
          },
        };
      }),
    },
  });
  const r = await squareCall(env, "POST", "/v2/catalog/batch-upsert", { idempotency_key: crypto.randomUUID(), batches: [{ objects }] });
  if (!r.ok) {
    const e = (r.data.errors || [])[0] || {};
    return json({ error: `Square didn't save it: ${e.detail || r.status}` }, 502);
  }
  const id = ((r.data.id_mappings || []).find(m => m.client_object_id === "#item") || {}).object_id;
  if (id && b.preorder !== undefined) await savePreorder(env, id, b.preorder);
  await forgetCatalog(env);
  return json({ ok: true, id });
}

// A new event or partner category
async function createCategory(request, env) {
  if (!squareReady(env)) return json({ error: "Square isn't connected yet." }, 503);
  const name = cleanText((await readJson(request)).name, 80);
  if (!name) return json({ error: "Name the new event or partner." }, 400);
  const r = await squareCall(env, "POST", "/v2/catalog/object", {
    idempotency_key: crypto.randomUUID(), object: { type: "CATEGORY", id: "#category", category_data: { name } },
  });
  if (!r.ok) {
    const e = (r.data.errors || [])[0] || {};
    return json({ error: `Square didn't save it: ${e.detail || r.status}` }, 502);
  }
  return json({ ok: true, id: r.data.catalog_object.id });
}

// Edit an item: name, description, event, price, on the website or not, stock tracking
async function updateItem(request, env, id) {
  if (!squareReady(env)) return json({ error: "Square isn't connected yet." }, 503);
  const b = await readJson(request);
  const { form, error } = readItemForm(b, false);
  if (error) return json({ error }, 400);
  const got = await squareCall(env, "GET", `/v2/catalog/object/${encodeURIComponent(id)}`);
  const obj = got.data && got.data.object;
  if (!got.ok || !obj || obj.type !== "ITEM") return json({ error: "That item isn't in Square anymore." }, 404);
  const d = obj.item_data;
  if (form.name) d.name = form.name;
  if (form.description !== undefined) {
    d.description = form.description;
    delete d.description_html;
    delete d.description_plaintext;
  }
  const websiteId = b.online !== undefined || b.category_id !== undefined ? await websiteCategoryId(env, !!b.online) : null;
  let cats = (d.categories || []).map(c => c.id);
  if (b.category_id !== undefined) {
    const keep = cats.filter(c => c === websiteId);
    const chosen = cleanText(b.category_id, 64);
    cats = chosen ? [chosen, ...keep] : keep;
    if (chosen) d.reporting_category = { id: chosen }; else delete d.reporting_category;
  }
  if (b.online !== undefined && websiteId) {
    cats = cats.filter(c => c !== websiteId);
    if (b.online) cats.push(websiteId);
  }
  d.categories = cats.map(c => ({ id: c }));
  for (const v of d.variations || []) {
    const vd = v.item_variation_data;
    if (form.price !== null) {
      const cents = BIG_SIZE.test(vd.name || "") && form.big_price ? form.big_price : form.price;
      vd.pricing_type = "FIXED_PRICING";
      vd.price_money = { amount: cents, currency: "USD" };
    }
    if (b.track !== undefined) {
      vd.track_inventory = !!b.track;
      for (const o of vd.location_overrides || []) if (o.location_id === env.SQUARE_LOCATION_ID) o.track_inventory = !!b.track;
    }
  }
  const r = await squareCall(env, "POST", "/v2/catalog/object", { idempotency_key: crypto.randomUUID(), object: obj });
  if (!r.ok) {
    const e = (r.data.errors || [])[0] || {};
    return json({ error: `Square didn't save it: ${e.detail || r.status}` }, 502);
  }
  if (b.preorder !== undefined) await savePreorder(env, id, b.preorder);
  await forgetCatalog(env);
  return json({ ok: true });
}

// A photo for an item, sent straight on to Square
async function uploadItemImage(request, env, id) {
  if (!squareReady(env)) return json({ error: "Square isn't connected yet." }, 503);
  const type = (request.headers.get("Content-Type") || "").split(";")[0];
  if (!/^image\/(jpeg|png|gif)$/.test(type)) return json({ error: "Use a JPG, PNG or GIF photo." }, 400);
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > 14_000_000) return json({ error: "That photo is too large." }, 413);
  const fd = new FormData();
  fd.append("request", new Blob([JSON.stringify({
    idempotency_key: crypto.randomUUID(), object_id: id, is_primary: true,
    image: { type: "IMAGE", id: "#image", image_data: { name: "Website photo" } },
  })], { type: "application/json" }));
  fd.append("image_file", new Blob([bytes], { type }), "photo." + type.split("/")[1]);
  const base = env.SQUARE_API_BASE ||
    (env.SQUARE_ENVIRONMENT === "sandbox" ? "https://connect.squareupsandbox.com" : "https://connect.squareup.com");
  const r = await fetch(base + "/v2/catalog/images", {
    method: "POST",
    headers: { "Authorization": `Bearer ${env.SQUARE_ACCESS_TOKEN}`, "Square-Version": SQUARE_VERSION },
    body: fd,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = (data.errors || [])[0] || {};
    return json({ error: `Square didn't take the photo: ${e.detail || r.status}` }, 502);
  }
  await forgetCatalog(env);
  return json({ ok: true, url: (data.image && data.image.image_data || {}).url || null });
}

async function listOrders(env) {
  const { results } = await env.DB.prepare(
    `SELECT id, kind, items, subtotal_cents, paid_cents, fulfillment, status, handled, note,
            buyer_name, buyer_email, buyer_phone, ship_to, created_at, paid_at, notified
       FROM shop_orders
      WHERE status = 'paid'
      ORDER BY id DESC LIMIT 300`
  ).all();
  for (const o of results) o.items = JSON.parse(o.items || "[]");
  return json({ orders: results, statuses: ORDER_STATUSES }, 200, { "Cache-Control": "no-store" });
}

// Off the admin list (a test or a mistake); Square keeps its own record
async function removeOrder(env, id) {
  const r = await env.DB.prepare(`UPDATE shop_orders SET status = 'removed' WHERE id = ? AND status = 'paid'`).bind(id).run();
  if (!r.meta.changes) return json({ error: "Order not found." }, 404);
  return json({ ok: true });
}

async function updateOrder(request, env, id) {
  const b = await readJson(request);
  const sets = [], vals = [];
  if (b.handled !== undefined) {
    if (!ORDER_STATUSES.includes(b.handled)) return json({ error: "Unknown status." }, 400);
    sets.push("handled = ?"); vals.push(b.handled);
  }
  if (b.note !== undefined) { sets.push("note = ?"); vals.push(String(b.note).slice(0, 4000)); }
  if (!sets.length) return json({ error: "Nothing to change." }, 400);
  const r = await env.DB.prepare(`UPDATE shop_orders SET ${sets.join(", ")} WHERE id = ?`).bind(...vals, id).run();
  if (!r.meta.changes) return json({ error: "Order not found." }, 404);
  return json({ ok: true });
}


// ---------------------------------------------------------------- pre-orders
// Items sold before they're made (event shirts). Saved here by Square item id:
// { until: last day to order "YYYY-MM-DD" or "", ready: "Ready by June 14" }.
// While a pre-order is open, stock doesn't limit sales.

const todayNY = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const preorderActive = p => !!p && (!p.until || p.until >= todayNY());
async function allPreorders(env) {
  const row = await kvGet(env, "preorders");
  return (row && row.value) || {};
}
async function activePreorders(env) {
  const all = await allPreorders(env);
  return Object.fromEntries(Object.entries(all).filter(([, p]) => preorderActive(p)));
}
async function savePreorder(env, itemId, p) {
  const all = await allPreorders(env);
  if (p && p.on) all[itemId] = { until: /^\d{4}-\d{2}-\d{2}$/.test(String(p.until || "")) ? p.until : "", ready: cleanText(p.ready, 120) };
  else delete all[itemId];
  await kvPut(env, "preorders", all, 0);
}

// ---------------------------------------------------------------- low stock

// Items at or below this count show in red on the admin page
const lowStockLevel = env => Math.max(0, parseInt(env.LOW_STOCK || "2", 10) || 0);


// ---------------------------------------------------------------- customer updates
// "Your order is ready" messages from the admin page go out from the shop's own
// email app or as a text; this records that the customer was told.

async function notifyCustomer(request, env) {
  const b = await readJson(request);
  const id = parseInt(b.id, 10);
  const table = b.kind === "order" ? "shop_orders" : b.kind === "request" ? "requests" : null;
  if (!table || !id) return json({ error: "Which order?" }, 400);
  const row = await env.DB.prepare(
    table === "requests" ? `SELECT email FROM requests WHERE id = ?` : `SELECT buyer_email AS email FROM shop_orders WHERE id = ?`
  ).bind(id).first();
  if (!row) return json({ error: "Order not found." }, 404);
  const how = cleanText(b.manual, 20) || "email app";
  const label = `${cleanText(b.label, 40) || "Update"} · ${how} · ${new Date().toLocaleDateString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" })}`;
  await env.DB.prepare(`UPDATE ${table} SET notified = ? WHERE id = ?`).bind(label, id).run();
  return json({ ok: true, notified: label });
}

// ---------------------------------------------------------------- banners and photos
// Saved in kv "site": { banners: [...], photos: { hidden: [], captions: {}, replace: {}, groups: {} } }
//   banners   notices shown on the site (a thin bar, or a bigger feature banner)
//   hidden    keys of the site's own gallery photos taken off the site
//   captions  new captions for the site's own gallery photos
//   replace   key -> id of an uploaded photo shown instead of the site's own one
//   groups    key -> the Our Work group a site photo was moved to
// and themes: holiday looks, each { id, name, when: "off"|"on"|"dates", start, end (MM-DD,
// every year), photos: { key -> id } } that swap the logos and flying pig while active.
// A key is a work photo name ("military-shadow-boxes_05") or a file ("images/painting.webp").
// Photos added from the admin page are in the site_photos table.

const BANNER_STYLES = ["pink", "black", "cream", "alert"];
const PAGES = ["all", "home", "work", "shop", "order", "design", "visit", "story", "help"];
const PHOTO_KEY = /^(?:[\w-]{1,80}|images\/[\w-]{1,80}\.(?:webp|png|jpg))$/;
const MAX_PHOTO_BYTES = 1_900_000, MAX_SMALL_BYTES = 700_000;

// Google reviews shown on the home page until the shop saves its own list (Admin → Banners)
const STARTING_REVIEWS = [
  { name: "Wyatt W.", text: "They made all the shirts for the Lewis County Ren Faire and North Country Scare. Also made the logos and just overall do an amazing job. I wouldn't go anywhere else. If I could give 100 stars I would." },
  { name: "Summer", text: "5 stars for quality, but honestly if I could give 10 stars for customer service, I would. I have gotten (in total) about 8 pieces from them and every time was just over the moon with my interactions with them and the quality product I received. Can't say enough good things about this place and I'd absolutely recommend them to anyone and any company looking for going away gifts." },
];

async function siteData(env) {
  const row = await kvGet(env, "site");
  const v = (row && row.value) || {};
  return { banners: v.banners || [], themes: v.themes || [], reviews: v.reviews || STARTING_REVIEWS, planner: v.planner || null, nopickup: v.nopickup || [],
           photos: { hidden: [], captions: {}, replace: {}, groups: {}, ...(v.photos || {}) } };
}

const THEME_KEYS = ["images/logo-full.webp", "images/logo-mark.webp", "images/flying-pig.webp"];
// The holiday look showing today: one turned on, else the first whose dates include today
function activeTheme(themes, today) {
  const md = today.slice(5);
  const inDates = t => t.start && t.end && (t.start <= t.end ? md >= t.start && md <= t.end : md >= t.start || md <= t.end);
  return themes.find(t => t.when === "on") || themes.find(t => t.when === "dates" && inDates(t)) || null;
}

function bannerActive(b, today) {
  return b.on && (!b.start || b.start <= today) && (!b.end || b.end >= today);
}

async function publicSite(env) {
  const site = await siteData(env);
  const today = todayNY();
  const { results } = await env.DB.prepare(
    `SELECT id, grp, caption FROM site_photos WHERE kind = 'gallery' ORDER BY sort, id`).all();
  const theme = activeTheme(site.themes, today);
  return json({
    banners: site.banners.filter(b => bannerActive(b, today)).map(({ on, start, end, ...b }) => b),
    ...site.photos,
    replace: { ...site.photos.replace, ...(theme ? theme.photos : {}) },
    theme: theme ? theme.name : "",
    reviews: site.reviews,
    nopickup: site.nopickup.filter(r => r.end >= today),
    ...(site.planner ? { planner: site.planner } : {}),
    ...(env.PREVIEW ? { preview: true } : {}),
    added: results.map(r => ({ id: r.id, group: r.grp, caption: r.caption })),
  }, 200, { "Cache-Control": "public, max-age=60" });
}

async function servePhoto(env, id, small) {
  const r = await env.DB.prepare(`SELECT ${small ? "small" : "full"} AS data, mime FROM site_photos WHERE id = ?`).bind(id).first();
  if (!r) return new Response("Not found", { status: 404 });
  return new Response(new Uint8Array(r.data), {
    headers: { "Content-Type": r.mime, "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" },
  });
}

async function adminSite(env) {
  const site = await siteData(env);
  const { results } = await env.DB.prepare(
    `SELECT id, kind, grp, caption, sort, created_at FROM site_photos ORDER BY sort, id`).all();
  const theme = activeTheme(site.themes, todayNY());
  return json({ ...site, activeTheme: theme ? theme.id : "", uploads: results, styles: BANNER_STYLES, pages: PAGES }, 200, { "Cache-Control": "no-store" });
}

const safeLink = v => {
  const l = cleanText(v, 300);
  if (!l) return "";
  return /^(https?:\/\/|mailto:|tel:|\/|[\w-]+\.html)/i.test(l) && !/^\s*javascript:/i.test(l) ? l : null;
};

async function saveSite(request, env) {
  const b = await readJson(request);
  const site = await siteData(env);
  if (b.banners !== undefined) {
    if (!Array.isArray(b.banners) || b.banners.length > 30) return json({ error: "Up to 30 banners." }, 400);
    const out = [];
    for (const x of b.banners) {
      const link = safeLink(x.link);
      if (link === null) return json({ error: `The link "${cleanText(x.link, 60)}" isn't a web address. Start it with https://` }, 400);
      const banner = {
        id: cleanText(x.id, 40) || crypto.randomUUID().slice(0, 8),
        kind: x.kind === "feature" ? "feature" : "bar",
        title: cleanText(x.title, 120), text: cleanText(x.text, 400),
        button: cleanText(x.button, 40), link,
        style: BANNER_STYLES.includes(x.style) ? x.style : "pink",
        pages: (Array.isArray(x.pages) ? x.pages : ["all"]).filter(p => PAGES.includes(p)),
        start: /^\d{4}-\d{2}-\d{2}$/.test(x.start || "") ? x.start : "",
        end: /^\d{4}-\d{2}-\d{2}$/.test(x.end || "") ? x.end : "",
        photo: Number.isInteger(x.photo) ? x.photo : null,
        on: !!x.on,
      };
      if (!banner.pages.length) banner.pages = ["all"];
      if (!banner.text && !banner.title) return json({ error: "Each banner needs some words." }, 400);
      out.push(banner);
    }
    site.banners = out;
  }
  if (b.photos !== undefined) {
    const p = b.photos || {};
    const keys = a => (Array.isArray(a) ? a : []).filter(k => PHOTO_KEY.test(k)).slice(0, 500);
    const map = (o, f) => Object.fromEntries(Object.entries(o && typeof o === "object" ? o : {}).filter(([k]) => PHOTO_KEY.test(k)).slice(0, 500).map(([k, v]) => [k, f(v)]));
    site.photos = {
      hidden: [...new Set(keys(p.hidden))],
      captions: map(p.captions, v => cleanText(v, 120)),
      replace: Object.fromEntries(Object.entries(map(p.replace, v => parseInt(v, 10))).filter(([, v]) => v > 0)),
      groups: Object.fromEntries(Object.entries(map(p.groups, v => cleanText(v, 60))).filter(([, v]) => v)),
    };
  }
  if (b.reviews !== undefined) {
    if (!Array.isArray(b.reviews) || b.reviews.length > 12) return json({ error: "Up to 12 reviews." }, 400);
    site.reviews = b.reviews.map(r => ({ text: cleanText(r && r.text, 600), name: cleanText(r && r.name, 60) })).filter(r => r.text);
  }
  if (b.nopickup !== undefined) {
    // Dates when nobody can pick up an order (the order form and shop warn about them)
    if (!Array.isArray(b.nopickup) || b.nopickup.length > 12) return json({ error: "Up to 12 date ranges." }, 400);
    const day = v => /^\d{4}-\d{2}-\d{2}$/.test(v || "") ? v : "";
    site.nopickup = b.nopickup.map(r => ({ start: day(r && r.start), end: day(r && r.end) || day(r && r.start), note: cleanText(r && r.note, 120) }))
      .filter(r => r.start && r.end >= r.start).sort((a, c) => a.start.localeCompare(c.start));
  }
  if (b.planner !== undefined) {
    const r = cleanPlanner(b.planner);
    if (r.error) return json({ error: r.error }, 400);
    site.planner = r.planner;
  }
  if (b.themes !== undefined) {
    if (!Array.isArray(b.themes) || b.themes.length > 20) return json({ error: "Up to 20 holiday looks." }, 400);
    const md = v => /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(v || "") ? v : "";
    site.themes = b.themes.map(t => ({
      id: cleanText(t.id, 40) || crypto.randomUUID().slice(0, 8),
      name: cleanText(t.name, 40) || "Holiday look",
      when: ["on", "dates"].includes(t.when) ? t.when : "off",
      start: md(t.start), end: md(t.end),
      photos: Object.fromEntries(THEME_KEYS.map(k => [k, parseInt((t.photos || {})[k], 10)]).filter(([, v]) => v > 0)),
    }));
    if (site.themes.filter(t => t.when === "on").length > 1) return json({ error: "Only one holiday look can be on at a time." }, 400);
  }
  await kvPut(env, "site", site, 0);
  const theme = activeTheme(site.themes, todayNY());
  return json({ ok: true, ...site, activeTheme: theme ? theme.id : "" });
}

// Shadow Box Planner choices (Admin → Shadow Box Planner). Anything left out keeps the planner's starting list.
const PLANNER_CATS = ["flag", "medal", "rank", "badge", "patch", "photo", "coin", "other"];
const PLANNER_SHAPES = ["rect", "rounded", "circle", "oval", "triangle", "shield", "medal", "ribbon", "chevron", "tab", "pennant", "jacket", "tags", "star", "openflag", "colors", "snowshoe", "crest", "diamond", "banner", "photo"];
function cleanPlanner(p) {
  if (p === null) return { planner: null };
  if (!p || typeof p !== "object") return { error: "Couldn't read the planner choices." };
  const color = c => /^#[0-9a-f]{6}$/i.test(c || "") ? c.toLowerCase() : "";
  const inch = v => { const n = Math.round(parseFloat(v) * 100) / 100; return n >= 0.25 && n <= 72 ? n : 0; };
  const list = (v, max, what) => { if (v === undefined) return undefined; if (!Array.isArray(v)) throw new Error(`Couldn't read the ${what}.`); if (v.length > max) throw new Error(`Up to ${max} ${what}.`); return v; };
  const named = (v, what) => { const l = list(v, 40, what); if (!l) return undefined;
    const out = l.map(o => ({ name: cleanText(o && o.name, 30), color: color(o && o.color) })).filter((o, i, all) => o.name && o.color && all.findIndex(x => x.name === o.name) === i);
    if (!out.length) throw new Error(`Keep at least one in ${what}.`); return out; };
  try {
    const out = {};
    const sizes = list(p.sizes, 40, "box sizes");
    if (sizes) {
      out.sizes = [...new Set(sizes.map(z => String(z || "").replace(/\s/g, "").toLowerCase().replace("×", "x"))
        .filter(z => /^\d{1,2}(\.\d{1,2})?x\d{1,2}(\.\d{1,2})?$/.test(z) && z.split("x").every(n => +n >= 4 && +n <= 72)))];
      if (!out.sizes.length) throw new Error("Keep at least one box size.");
    }
    for (const [k, what] of [["backgrounds", "backgrounds"], ["frames", "frames"], ["plateColors", "plate colors"]]) { const v = named(p[k], what); if (v) out[k] = v; }
    if (p.borders !== undefined) { const l = list(p.borders, 20, "borders"); out.borders = l.map(o => ({ name: cleanText(o && o.name, 30), color: color(o && o.color) })).filter((o, i, all) => o.name && o.color && all.findIndex(x => x.name === o.name) === i); }
    if (p.mats !== undefined) { const l = list(p.mats, 40, "mats"); out.mats = l.map(o => ({ name: cleanText(o && o.name, 30), color: color(o && o.color) })).filter((o, i, all) => o.name && o.color && all.findIndex(x => x.name === o.name) === i); }
    const matWidths = list(p.matWidths, 12, "mat widths");
    if (matWidths) { out.matWidths = [...new Set(matWidths.map(w => String(inch(w) || "")).filter(w => w && +w <= 8))]; if (!out.matWidths.length) throw new Error("Keep at least one mat width."); }
    if (p.edge !== undefined) { const e = Math.round(parseFloat(p.edge) * 100) / 100; if (!(e >= 0 && e <= 4)) throw new Error("Space around the edge should be 0 to 4 inches."); out.edge = e; }
    const widths = list(p.plateWidths, 20, "plate widths");
    if (widths) { out.plateWidths = [...new Set(widths.map(w => String(inch(w) || "")).filter(w => w && +w >= 1 && +w <= 36))]; if (!out.plateWidths.length) throw new Error("Keep at least one plate width."); }
    const purposes = list(p.purposes, 20, "reasons");
    if (purposes) { out.purposes = purposes.map(x => ({ name: cleanText(x && x.name, 30), text: cleanText(x && x.text, 300) })).filter(x => x.name); if (!out.purposes.length) throw new Error("Keep at least one reason."); }
    const items = list(p.items, 120, "items");
    if (items) out.items = items.map((it, i) => {
      if (!it || typeof it !== "object") return null;
      const sizes = (Array.isArray(it.sizes) ? it.sizes : []).slice(0, 12).map(z => ({ label: cleanText(z && z.label, 30), w: inch(z && z.w), h: inch(z && z.h) }))
        .filter(z => z.w && z.h).map(z => ({ ...z, label: z.label || `${z.w} × ${z.h} in` }));
      return { id: /^[\w-]{1,24}$/.test(it.id || "") ? it.id : "i" + (i + 1) + "-" + crypto.randomUUID().slice(0, 4), name: cleanText(it.name, 40),
        cat: PLANNER_CATS.includes(it.cat) ? it.cat : "other", shape: PLANNER_SHAPES.includes(it.shape) ? it.shape : "rect",
        color: color(it.color) || "#888888", flat: !!it.flat, photo: Math.max(0, parseInt(it.photo, 10) || 0), sizes };
    }).filter(it => it && it.name && it.sizes.length);
    const starters = list(p.starters, 30, "starter ideas");
    if (starters) out.starters = starters.map(st => st && typeof st === "object" && ({
      name: cleanText(st.name, 40), kind: st.kind === "frame" ? "frame" : "shadowbox",
      size: /^\d{1,2}(\.\d{1,2})?x\d{1,2}(\.\d{1,2})?$/.test(String(st.size || "")) ? String(st.size) : "16x20", wide: !!st.wide,
      purpose: cleanText(st.purpose, 30), plate: st.plate !== false, border: cleanText(st.border, 30), lines: !!st.lines, layout: ["rows", "around", "grid"].includes(st.layout) ? st.layout : "rows",
      items: (Array.isArray(st.items) ? st.items : []).slice(0, 40).filter(u => u && /^[\w-]{1,24}$/.test(u.item || "")).map(u => ({ item: u.item, size: Math.min(11, Math.max(0, parseInt(u.size, 10) || 0)) })),
    })).filter(st => st && st.name);
    return { planner: out };
  } catch (err) { return { error: err.message }; }
}

// A photo from the admin page: the browser sends a big copy and a small copy
async function addPhoto(request, env) {
  let form;
  try { form = await request.formData(); } catch { return json({ error: "Couldn't read the photo." }, 400); }
  const full = form.get("full"), small = form.get("small");
  if (!full || typeof full !== "object" || !small || typeof small !== "object") return json({ error: "No photo was sent." }, 400);
  if (!/^image\/(jpeg|png|webp)$/.test(full.type)) return json({ error: "Use a JPG, PNG or WebP photo." }, 415);
  if (full.size > MAX_PHOTO_BYTES || small.size > MAX_SMALL_BYTES) return json({ error: "That photo is too large." }, 413);
  const kind = ["gallery", "replacement", "banner", "planner"].includes(form.get("kind")) ? form.get("kind") : "gallery";
  const max = await env.DB.prepare(`SELECT COALESCE(MAX(sort), 0) AS n FROM site_photos`).first();
  const row = await env.DB.prepare(
    `INSERT INTO site_photos (kind, grp, caption, full, small, mime, sort) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`
  ).bind(kind, cleanText(form.get("group"), 60), cleanText(form.get("caption"), 120),
         await full.arrayBuffer(), await small.arrayBuffer(), full.type, max.n + 1).first();
  return json({ ok: true, id: row.id });
}

async function updatePhoto(request, env, id) {
  const b = await readJson(request);
  const sets = [], vals = [];
  if (b.caption !== undefined) { sets.push("caption = ?"); vals.push(cleanText(b.caption, 120)); }
  if (b.group !== undefined) { sets.push("grp = ?"); vals.push(cleanText(b.group, 60)); }
  if (b.sort !== undefined) { sets.push("sort = ?"); vals.push(parseInt(b.sort, 10) || 0); }
  if (!sets.length) return json({ error: "Nothing to change." }, 400);
  const r = await env.DB.prepare(`UPDATE site_photos SET ${sets.join(", ")} WHERE id = ?`).bind(...vals, id).run();
  if (!r.meta.changes) return json({ error: "Photo not found." }, 404);
  return json({ ok: true });
}

async function deletePhoto(env, id) {
  await env.DB.prepare(`DELETE FROM site_photos WHERE id = ?`).bind(id).run();
  // Anything that showed this photo goes back to normal
  const site = await siteData(env);
  site.photos.replace = Object.fromEntries(Object.entries(site.photos.replace).filter(([, v]) => v !== id));
  for (const b of site.banners) if (b.photo === id) b.photo = null;
  await kvPut(env, "site", site, 0);
  return json({ ok: true });
}


// ---------------------------------------------------------------- shopVOX
// Each "Start an Order" request is copied into shopVOX as a Sales Lead, so the
// shop tracks everything in one place. Needs (Cloudflare → Variables and Secrets):
//   SHOPVOX_ACCOUNT_ID   the Account ID from shopVOX → your profile → API Access
//   SHOPVOX_API_TOKEN    the API Token from the same place (a Secret)
//   SHOPVOX_PIPELINE     the sales-lead pipeline name to file them in (required by shopVOX)
//   SHOPVOX_STAGE        optional: the stage new leads start in
//   SHOPVOX_SALES_REP    optional: the shopVOX user every website lead is assigned to (her name,
//                        or the start of it; her user ID is learned from a lead assigned to her)
//   SHOPVOX_SALES_REP_ID optional: her shopVOX user ID, if you'd rather set it directly
// API reference: https://shopvoxapi.docs.apiary.io

const shopvoxReady = env => !!(env.SHOPVOX_ACCOUNT_ID && env.SHOPVOX_API_TOKEN);
const randomKey = () => [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, "0")).join("");

async function shopvoxCall(env, method, path, body) {
  const url = new URL((env.SHOPVOX_API_BASE || "https://api.shopvox.com/v1") + path);
  url.searchParams.set("account_id", env.SHOPVOX_ACCOUNT_ID);
  url.searchParams.set("authToken", env.SHOPVOX_API_TOKEN);
  const r = await fetch(url, {
    method,
    headers: { ...(body instanceof FormData ? {} : { "Content-Type": "application/json" }), "Accept": "application/json",
               "Authorization": `Bearer ${env.SHOPVOX_API_TOKEN}`, "authToken": env.SHOPVOX_API_TOKEN, "accountID": env.SHOPVOX_ACCOUNT_ID },
    ...(body ? { body: body instanceof FormData ? body : JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { data = { raw: text.slice(0, 300) }; }
  return { ok: r.ok, status: r.status, data, retryAfter: Number(r.headers.get("retry-after")) || 0 };
}
// Read-only check (Admin → Setup): can the website read sales orders and quotes?
// shopVOX's reference says list calls without a filter return 401, so this tries a few filtered ways.
async function shopvoxPeek(env) {
  if (!shopvoxReady(env)) return json({ error: "shopVOX isn't set up on this site." }, 400);
  const since = new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10);
  const tries = [
    ["Sales orders, no filter", "/sales_orders"],
    ["Sales orders, active", "/sales_orders?active=true"],
    ["Sales orders, active, 5 per page", "/sales_orders?active=true&page=1&per_page=5"],
    ["Sales orders, open", "/sales_orders?workflow_state=open"],
    ["Sales orders, search", "/sales_orders?search=a&active=true"],
    [`Sales orders, changed since ${since}`, `/sales_orders?updated_since=${since}&active=true`],
    ["Quotes, active", "/quotes?active=true"],
    ["Sales leads, active (for comparison)", "/sales_leads?active=true"],
  ];
  const get = (o, ...keys) => { for (const k of keys) { const v = k.split(".").reduce((x, p) => x && x[p], o); if (v !== undefined && v !== null && v !== "" && typeof v !== "object") return v; } return ""; };
  const out = [];
  for (const [label, path] of tries) {
    const r = await shopvoxCall(env, "GET", path);
    const d = r.data || {}, list = Array.isArray(d) ? d : Object.values(d).find(v => Array.isArray(v)) || [];
    out.push({ label, path, status: r.status, ok: r.ok, error: r.ok ? "" : shopvoxError(r),
      count: list.length, keys: list[0] && typeof list[0] === "object" ? Object.keys(list[0]).slice(0, 60) : [],
      meta: Array.isArray(d) ? {} : Object.fromEntries(Object.entries(d).filter(([, v]) => !Array.isArray(v) && typeof v !== "object").slice(0, 10)),
      rows: list.slice(0, 15).map(o => ({
        number: get(o, "txnNumber", "number", "salesOrderNumber", "quoteNumber", "id"),
        title: get(o, "title", "name", "description"),
        customer: get(o, "customerName", "companyName", "company.name", "customer.name", "primaryContactName"),
        state: get(o, "workflowState", "status", "state", "stage.name"),
        due: get(o, "dueDate", "inHandsDate", "inHandDate", "dueAt", "expectedCloseDate"),
        total: get(o, "total", "totalPrice", "grandTotal", "totalAmount", "subtotal"),
      })) });
  }
  return json({ ok: true, tries: out }, 200, { "Cache-Control": "no-store" });
}
const shopvoxError = r => {
  const d = r.data || {};
  const str = v => typeof v === "string" ? v : v ? JSON.stringify(v) : "";
  const msg = str(d.error) || str(d.message) || (Array.isArray(d.errors) ? d.errors.map(str).join(", ") : str(d.errors)) || d.raw || "";
  return `shopVOX said ${r.status}${msg ? ": " + String(msg).slice(0, 200) : ""}`;
};

// The lead: title, every answer, and links to the customer's photos
async function pushRequestToShopvox(env, id, origin) {
  const r = await env.DB.prepare(`SELECT * FROM requests WHERE id = ?`).bind(id).first();
  if (!r) return { error: "Request not found." };
  if (r.shopvox_id) return { ok: true, id: r.shopvox_id };
  const { results: files } = await env.DB.prepare(`SELECT id, name, mime, share_key FROM request_files WHERE request_id = ?`).bind(id).all();
  for (const f of files) {
    if (!f.share_key) {
      f.share_key = randomKey();
      await env.DB.prepare(`UPDATE request_files SET share_key = ? WHERE id = ?`).bind(f.share_key, f.id).run();
    }
  }
  const base = env.SITE_URL || origin;
  if (!r.convert_key) {
    r.convert_key = randomKey();
    await env.DB.prepare(`UPDATE requests SET convert_key = ? WHERE id = ?`).bind(r.convert_key, id).run();
  }
  const code = r.promo && !/not valid/.test(r.promo) ? await env.DB.prepare(`SELECT * FROM promo_codes WHERE code = ?`).bind(r.promo).first() : null;
  const codeLine = !r.promo ? "" : code ? `DISCOUNT / REFERRAL CODE: ${code.code}${code.offer ? ` (${code.offer})` : ""}${code.who ? `, referred by ${code.who}` : ""}`
    : `CODE TYPED BUT NOT VALID: ${r.promo.replace(/ \(not valid\)$/, "")}`;
  const details = [
    ...(codeLine ? [codeLine, ""] : []),
    `PHOTOS AND EVERY ANSWER ON ONE PAGE: ${base}/api/order-view/${r.id}/${r.convert_key}`, "",
    `Website order ${r.ref}`,
    r.unit && `Unit: ${r.unit}`,
    r.needed_by && `Needed by: ${r.needed_by}`,
    r.fulfill && `Pick up / ship: ${r.fulfill}`,
    "",
    r.summary,
    files.length ? "\nPhotos and files from the customer:" : "",
    ...files.map(f => `${f.name}: ${base}/api/files/${f.id}/${f.share_key}`),
  ].filter(x => x !== null && x !== undefined && x !== false).join("\n").slice(0, 20000);

  // Attach the lead to the customer already in shopVOX, so no duplicate contacts:
  // same email first, then same name and phone, then a customer with the same name
  const who = await findShopvoxCustomer(env, r);
  const lead = {
    title: `${r.ref} · ${r.type || "Website order"} · ${r.name || "Customer"}${code ? ` · Code ${code.code}` : ""}`.slice(0, 200),
    details,
    workflowState: "new",
    nextContactDate: todayNY(),
    ...(who.contactId ? { primaryContactId: who.contactId } : { primaryContactName: r.name || "" }),
    ...(who.companyId ? { companyId: who.companyId } : { companyName: r.unit || r.name || "Website customer" }),
    email: r.email || "",
    phoneNumber: r.phone || "",
    leadSourceName: leadSource(r.type),
    ...(env.SHOPVOX_PIPELINE ? { pipelineName: env.SHOPVOX_PIPELINE } : {}),
    ...(env.SHOPVOX_STAGE ? { pipelineStageName: env.SHOPVOX_STAGE } : {}),
    ...(/^\d{4}-\d{2}-\d{2}$/.test(r.needed_by || "") ? { expectedCloseDate: r.needed_by } : {}),
  };
  // Photos go in as the lead's assets (uploaded files, like shopVOX's own lead form).
  // shopVOX keeps them all only when they're sent together as "asset[]" with the new
  // lead (tested on the shop's account 2026-11-12; updates afterward are ignored).
  const mode = ((await kvGet(env, "shopvox_asset_mode")) || {}).value || { how: "create-all", field: "asset[]" };
  const sendable = files.filter(f => /^image\/|^application\/pdf$/.test(f.mime));
  const firstPhoto = files.find(f => /^image\//.test(f.mime)) || sendable[0];
  const onCreate = !firstPhoto ? [] : mode && mode.how === "create-all" ? sendable : [firstPhoto];
  for (const f of onCreate) {
    const row = await env.DB.prepare(`SELECT data FROM request_files WHERE id = ?`).bind(f.id).first();
    f.bytes = row ? await fileBytes(env, f.id, row.data) : null;   // the whole file, full size
  }
  const toSend = onCreate.filter(f => f.bytes);
  const photoRow = toSend.length ? true : null;
  const field = mode && mode.how === "create-all" ? mode.field : "asset";
  const asForm = l => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(l)) if (v !== null && v !== undefined) fd.append(k, String(v));
    for (const f of toSend) fd.append(field, new Blob([f.bytes], { type: f.mime }), f.name);
    return fd;
  };
  const idOf = r => r.ok && r.data && (r.data.id || (r.data.salesLead || r.data.sales_lead || {}).id);
  const retryable = r => r.status >= 400 && r.status < 500 && r.status !== 401 && r.status !== 403;
  // Try with the photo, then without it if shopVOX won't take it; plain body first,
  // then wrapped in its name (some shopVOX endpoints want that)
  // Assign the sales rep (SHOPVOX_SALES_REP); if shopVOX doesn't know that name,
  // the lead still goes in, unassigned
  // The lead source names the kind of order ("Website – Military Framing"); if shopVOX
  // won't take a new source name, fall back to plain "Website"
  const plainSource = { ...lead, leadSourceName: "Website" };
  // The sales rep goes by her shopVOX user ID when we know it (set, or learned from
  // a lead already assigned to her), otherwise by name
  const repId = env.SHOPVOX_SALES_REP_ID || ((await kvGet(env, "shopvox_rep")) || {}).value?.id || "";
  const repField = repId ? { salesRepId: repId } : env.SHOPVOX_SALES_REP ? { salesRepName: env.SHOPVOX_SALES_REP } : null;
  const variants = [];
  if (repField) variants.push({ l: { ...lead, ...repField }, rep: true }, { l: { ...plainSource, ...repField }, rep: true });
  variants.push({ l: lead, rep: false }, { l: plainSource, rep: false });
  const tries = [];
  for (const v of variants) {
    if (photoRow) tries.push({ body: asForm(v.l), rep: v.rep });
    tries.push({ body: v.l, rep: v.rep });
  }
  let res = null, repUsed = false, photoSent = false;
  for (const t of tries) {
    const r = await shopvoxCall(env, "POST", "/sales_leads", t.body);
    if (!res || idOf(r)) { res = r; repUsed = t.rep; photoSent = t.body instanceof FormData; }
    if (idOf(r) || !retryable(r)) break;
  }
  const leadId = idOf(res);
  if (!leadId) {
    let err = shopvoxError(res);
    if (/pipeline/i.test(err) && !env.SHOPVOX_PIPELINE) err += ". Set SHOPVOX_PIPELINE to the name of your sales-lead pipeline (shopVOX → Settings → Sales Leads).";
    console.error("shopVOX lead failed", err);
    await env.DB.prepare(`UPDATE requests SET shopvox_error = ? WHERE id = ?`).bind(err, id).run();
    return { error: err };
  }
  await env.DB.prepare(`UPDATE requests SET shopvox_id = ?, shopvox_error = '' WHERE id = ?`).bind(String(leadId), id).run();

  // Who did shopVOX assign it to? If not the right rep, look up her ID and fix it
  let assignedTo = repNameOf(res.data);
  let note = "";
  const wanted = String(env.SHOPVOX_SALES_REP || "").trim().toLowerCase();
  if (wanted && !(assignedTo || "").toLowerCase().includes(wanted)) {
    const found = await findSalesRep(env, wanted, res.data && res.data.pipelineId);
    if (found) {
      await kvPut(env, "shopvox_rep", found, 0);
      const fix = await shopvoxCall(env, "PUT", `/sales_leads/${encodeURIComponent(leadId)}`, { salesRepId: found.id });
      if (fix.ok) assignedTo = repNameOf(fix.data) || found.name;
      note = fix.ok ? `Found ${found.name} in shopVOX; new leads go to her from now on.`
                    : `Found ${found.name} in shopVOX; new leads go to her from now on (assign this one by hand).`;
    } else {
      note = `shopVOX didn't assign it to "${env.SHOPVOX_SALES_REP}". In shopVOX, assign any one lead to her by hand, then send another test order so the site can learn her user ID.`;
    }
  }
  // If the photo test found that updates work, the rest go in one at a time
  const extra = mode && mode.how === "put" ? sendable.filter(f => !(photoSent && toSend.includes(f))) : [];
  let added = 0, refused = "";
  for (const f of extra) {
    const row = await env.DB.prepare(`SELECT data FROM request_files WHERE id = ?`).bind(f.id).first();
    if (!row) continue;
    const fd = new FormData();
    fd.append("asset", new Blob([await fileBytes(env, f.id, row.data)], { type: f.mime }), f.name);
    const up = await shopvoxCall(env, "PUT", `/sales_leads/${encodeURIComponent(leadId)}`, fd);
    if (up.ok) added++; else { refused = shopvoxError(up); break; }
  }
  const inLead = (photoSent ? toSend.length : 0) + added;
  if (sendable.length > 1 || refused) {
    const msg = inLead === sendable.length ? `All ${sendable.length} photos/files were sent to the lead's Assets.`
      : `${inLead} of ${sendable.length} photos/files went to the lead's Assets${refused ? ` (${refused})` : ""}; links to all of them are in the lead's details.`;
    note = note ? `${note} ${msg}` : msg;
  }
  return { ok: true, id: String(leadId), ...(assignedTo ? { assigned_to: assignedTo } : {}), ...(note ? { note } : {}), photos: { sent: inLead, total: sendable.length } };
}

const repNameOf = d => (d && ((d.salesRep && d.salesRep.name) || d.salesRepName)) || "";

// Her shopVOX user ID, from a lead in the pipeline that's already assigned to her
async function findSalesRep(env, wanted, pipelineId) {
  const match = rep => rep && rep.id && String(rep.name || "").toLowerCase().includes(wanted);
  if (pipelineId) {
    const st = await shopvoxCall(env, "GET", `/sales_leads_stages?pipeline_id=${encodeURIComponent(pipelineId)}`);
    const stages = (st.ok && st.data && st.data.pipeline && st.data.pipeline.stages) || [];
    for (const stage of stages) for (const l of stage.salesLeads || []) if (match(l.salesRep)) return { id: l.salesRep.id, name: l.salesRep.name };
  }
  return null;
}

const listOf = (d, key) => Array.isArray(d) ? d : (d && (d[key] || d.data)) || [];
const digits = v => String(v || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
async function findShopvoxCustomer(env, r) {
  const email = String(r.email || "").trim().toLowerCase();
  const name = String(r.name || "").trim().toLowerCase();
  const phone = digits(r.phone);
  const emailsOf = c => [c.email, ...(c.emails || []).map(e => e && e.email)].filter(Boolean).map(e => String(e).trim().toLowerCase());
  const phonesOf = c => [c.phone, c.phoneWithExt, ...(c.phones || []).map(p => p && p.phone)].map(digits).filter(Boolean);
  const pick = c => ({ contactId: c.id, companyId: (c.company && c.company.id) || c.companyId || null });
  try {
    let contact = null;
    if (email) {
      const got = await shopvoxCall(env, "GET", `/contacts?search=${encodeURIComponent(email)}&active=true`);
      contact = (got.ok && listOf(got.data, "contacts").find(c => emailsOf(c).includes(email))) || null;
    }
    if (!contact && name && phone.length >= 7) {
      const got = await shopvoxCall(env, "GET", `/contacts?search=${encodeURIComponent(r.name.trim())}&active=true`);
      contact = (got.ok && listOf(got.data, "contacts").find(c => String(c.name || "").trim().toLowerCase() === name && phonesOf(c).includes(phone))) || null;
    }
    // Military orders: the unit is the customer in shopVOX ("1-32 B Co"), so the lead
    // goes on that unit's record; the soldier is its contact when they're already on it
    const unit = String(r.unit || "").trim();
    if (unit) {
      const got = await shopvoxCall(env, "GET", `/companies?name=${encodeURIComponent(unit)}&active=true`);
      const co = got.ok && listOf(got.data, "companies").find(c => String(c.name || "").trim().toLowerCase() === unit.toLowerCase());
      if (co) {
        const mine = contact && pick(contact).companyId === co.id;
        return { contactId: mine ? contact.id : null, companyId: co.id };
      }
    }
    if (contact) return pick(contact);
    if (name) {
      const got = await shopvoxCall(env, "GET", `/companies?name=${encodeURIComponent(r.name.trim())}&active=true`);
      const hit = got.ok && listOf(got.data, "companies").find(c => String(c.name || "").trim().toLowerCase() === name);
      if (hit) return { contactId: null, companyId: hit.id };
    }
  } catch (e) { console.error("shopVOX lookup failed", e); }
  return { contactId: null, companyId: null };
}

// "Website – Military Framing" (test orders and unknown types are just "Website")
const leadSource = type => {
  const t = cleanText(String(type || "").replace(/\(test\)/i, ""), 60);
  return t ? `Website – ${t}` : "Website";
};

async function sendRequestToShopvox(env, id, origin) {
  if (!shopvoxReady(env)) return json({ error: "Add the shopVOX Account ID and API Token in Cloudflare first (see Setup)." }, 503);
  const r = await pushRequestToShopvox(env, id, origin);
  return r.ok ? json(r) : json({ error: r.error }, r.error === "Request not found." ? 404 : 502);
}

// ---------------------------------------------------------------- lead -> sales order
// shopVOX's API can make sales orders but not quotes. This makes the sales order from
// the lead as it is now in shopVOX (its customer, company and rep, even if someone
// changed them there), with every answer and photo link. Prices are added in shopVOX.
// One page with everything the customer sent (answers and photos), for whoever builds
// the quote or sales order in shopVOX. The lead links to it.

const htmlEsc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function pageHtml(title, body, status = 200, wide = false, pics = false) {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${htmlEsc(title)} · ${htmlEsc(BRAND_NAME)}</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#141112;color:#f6eef0;font:16px/1.5 Lato,Arial,sans-serif;padding:16px;box-sizing:border-box}
main{width:min(520px,calc(100vw - 32px));box-sizing:border-box;background:#221b1e;border:1px solid rgba(231,163,184,.35);border-radius:18px;padding:28px}
h1{font:600 1.9rem/1.15 Georgia,serif;margin:0 0 12px}dl{display:grid;grid-template-columns:auto 1fr;gap:6px 14px;margin:16px 0}
dt{color:#bba7ae}dd{margin:0}.btn{display:inline-block;margin-top:8px;padding:14px 26px;border:0;border-radius:999px;background:#e7a3b8;color:#141112;
font:700 1rem Lato,Arial,sans-serif;letter-spacing:.06em;text-transform:uppercase;cursor:pointer;text-decoration:none;text-align:center}.hint{color:#bba7ae;font-size:.92rem}
.ok{color:#9fd8a8}.bad{color:#f0a49a}
h2{font:600 1.3rem Georgia,serif;margin:22px 0 10px}pre{white-space:pre-wrap;background:#141112;border:1px solid rgba(246,238,240,.1);border-radius:12px;padding:14px;font:15px/1.55 Lato,Arial,sans-serif}
.pics{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px}.pics a{color:#bba7ae;font-size:.8rem;text-decoration:none;word-break:break-all}
.pics img{display:block;width:100%;aspect-ratio:1;object-fit:cover;border-radius:10px;border:1px solid rgba(231,163,184,.35);margin-bottom:4px}.pics .file{color:#e7a3b8}
main.wide{width:min(960px,calc(100vw - 32px))}</style></head><body><main${wide ? ' class="wide"' : ""}>${body}</main></body></html>`, {
    status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY",
      "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'", "Referrer-Policy": "no-referrer" },
  });
}
// Every photo and file from one order in a single .zip, to drop into a shopVOX
// sales order's Assets in one go. Stored, not compressed (photos are already compressed).
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(bytes) { let c = 0xffffffff; for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function makeZip(entries) {
  const enc = new TextEncoder(), parts = [], central = [];
  const d = new Date(), time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  let offset = 0;
  for (const e of entries) {
    const name = enc.encode(e.name), crc = crc32(e.data), size = e.data.length;
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
    h.setUint16(10, time, true); h.setUint16(12, date, true); h.setUint32(14, crc, true); h.setUint32(18, size, true); h.setUint32(22, size, true);
    h.setUint16(26, name.length, true); h.setUint16(28, 0, true);
    parts.push(new Uint8Array(h.buffer), name, e.data);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true);
    c.setUint16(12, time, true); c.setUint16(14, date, true); c.setUint32(16, crc, true); c.setUint32(20, size, true); c.setUint32(24, size, true);
    c.setUint16(28, name.length, true); c.setUint32(42, offset, true);
    central.push(new Uint8Array(c.buffer), name);
    offset += 30 + name.length + size;
  }
  const cdSize = central.reduce((n, p) => n + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: "application/zip" });
}
async function orderPhotosZip(env, id, key) {
  const r = await env.DB.prepare(`SELECT ref, convert_key FROM requests WHERE id = ?`).bind(id).first();
  if (!r || !r.convert_key || !timingSafeEqual(r.convert_key, key)) return new Response("Not found", { status: 404 });
  const { results } = await env.DB.prepare(`SELECT id, name, data FROM request_files WHERE request_id = ? ORDER BY id`).bind(id).all();
  const used = new Set();
  const entries = [];
  for (const f of results) {
    let name = String(f.name || "photo").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(-100) || "photo";
    for (let n = 2; used.has(name.toLowerCase()); n++) name = name.replace(/(\.[^.]*)?$/, m => `-${n}${m}`);
    used.add(name.toLowerCase());
    entries.push({ name, data: await fileBytes(env, f.id, f.data) });
  }
  const ref = String(r.ref || "order").replace(/[^\w-]/g, "");
  return new Response(makeZip(entries), { headers: { "Content-Type": "application/zip",
    "Content-Disposition": `attachment; filename="${ref}-photos.zip"`, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
}

async function orderViewPage(env, id, key, origin) {
  const r = await env.DB.prepare(`SELECT * FROM requests WHERE id = ?`).bind(id).first();
  if (!r || !r.convert_key || !timingSafeEqual(r.convert_key, key)) return pageHtml("Link not found", "<h1>This link isn't valid</h1>", 404);
  const { results: files } = await env.DB.prepare(`SELECT id, name, mime, share_key FROM request_files WHERE request_id = ?`).bind(id).all();
  for (const f of files) if (!f.share_key) {
    f.share_key = randomKey();
    await env.DB.prepare(`UPDATE request_files SET share_key = ? WHERE id = ?`).bind(f.share_key, f.id).run();
  }
  const pics = files.map(f => {
    const src = `/api/files/${f.id}/${f.share_key}`;
    return /^image\//.test(f.mime) ? `<a href="${src}" target="_blank" rel="noopener"><img src="${src}" alt="${htmlEsc(f.name)}"><span>${htmlEsc(f.name)}</span></a>`
      : `<a class="file" href="${src}" target="_blank" rel="noopener">${htmlEsc(f.name)}</a>`;
  }).join("");
  return pageHtml(`${r.ref} order`, `<h1>${htmlEsc(r.type || "Order")} · ${htmlEsc(r.name || "")}</h1>
    <dl><dt>Order</dt><dd>${htmlEsc(r.ref)}</dd>${r.unit ? `<dt>Unit</dt><dd>${htmlEsc(r.unit)}</dd>` : ""}
    <dt>Needed by</dt><dd>${htmlEsc(r.needed_by || "—")}</dd><dt>Pick up / ship</dt><dd>${htmlEsc(r.fulfill || "—")}</dd>
    ${r.phone ? `<dt>Phone</dt><dd>${htmlEsc(r.phone)}</dd>` : ""}${r.email ? `<dt>Email</dt><dd>${htmlEsc(r.email)}</dd>` : ""}</dl>
    ${files.length ? `<h2>Photos &amp; files (${files.length})</h2><div class="pics">${pics}</div>
      <p><a class="btn" href="/api/order-view/${r.id}/${r.convert_key}/photos.zip">Download all photos</a></p>
      <p class="hint">Click a photo to open it full size. To put them on the shopVOX sales order: download them, unzip, then drag them into the order's Assets.</p>` : ""}
    <h2>What they asked for</h2><pre>${htmlEsc(r.summary)}</pre>`, 200, true);
}

// ---------------------------------------------------------------- website visits
// The site sends { p: page, r: where they came from } once per page view. Only the
// shop's own pages count; bots and the admin page don't.
const VISIT_PAGES = new Set(["/", "/story", "/work", "/design", "/shop", "/order", "/help", "/visit",
  "/fort-drum", "/guidons", "/snowshoes", "/plaques", "/planner", "/order#started", "/order#sent"]);
function visitSource(ref, host) {
  let h = "";
  try { h = new URL(ref).hostname.replace(/^www\./, ""); } catch (e) { return "direct"; }
  if (!h || h === host.replace(/^www\./, "") || /thewhimsicalpig\.com$|workers\.dev$/.test(h)) return "";
  if (/(^|\.)google\./.test(h)) return "Google";
  if (/facebook\.com$|fb\.com$|fb\.me$/.test(h)) return "Facebook";
  if (/instagram\.com$/.test(h)) return "Instagram";
  if (/bing\.com$|duckduckgo\.com$|yahoo\.com$/.test(h)) return "Other search";
  return h.slice(0, 60);
}
async function countVisit(request, env) {
  const ua = request.headers.get("User-Agent") || "";
  if (!ua || /bot|crawl|spider|slurp|preview|monitor|headless|lighthouse|curl|python|wget/i.test(ua)) return new Response(null, { status: 204 });
  const b = await readJson(request);
  let p = String(b.p || "").toLowerCase().replace(/\.html$/, "").replace(/\/index$/, "/").slice(0, 40) || "/";
  if (!VISIT_PAGES.has(p)) return new Response(null, { status: 204 });
  // where they came from counts once, on the page they arrived at; moving around the site counts as ""
  const src = /#/.test(p) ? "" : visitSource(String(b.r || ""), new URL(request.url).hostname);
  await env.DB.prepare(`INSERT INTO page_views (day, path, source, n) VALUES (?, ?, ?, 1)
    ON CONFLICT (day, path, source) DO UPDATE SET n = n + 1`).bind(todayNY(), p, src).run();
  if (Math.random() < 0.01) await env.DB.prepare(`DELETE FROM page_views WHERE day < date('now', '-400 days')`).run();
  return new Response(null, { status: 204 });
}
async function visitStats(env) {
  const q = (sql, ...a) => env.DB.prepare(sql).bind(...a).all().then(r => r.results);
  const since = d => `date('now', '-${d} days')`;
  const pages = `path NOT LIKE '%#%'`;
  const [days, top, sources, orders] = await Promise.all([
    q(`SELECT day, SUM(n) AS n FROM page_views WHERE ${pages} AND day >= ${since(30)} GROUP BY day ORDER BY day`),
    q(`SELECT path, SUM(n) AS n FROM page_views WHERE ${pages} AND day >= ${since(30)} GROUP BY path ORDER BY n DESC`),
    q(`SELECT source, SUM(n) AS n FROM page_views WHERE ${pages} AND source != '' AND day >= ${since(30)} GROUP BY source ORDER BY n DESC LIMIT 12`),
    q(`SELECT path, SUM(n) AS n FROM page_views WHERE path LIKE '/order#%' AND day >= ${since(30)} GROUP BY path`),
  ]);
  const week = await q(`SELECT SUM(n) AS n FROM page_views WHERE ${pages} AND day >= ${since(7)}`);
  return json({ days, top, sources, week: (week[0] || {}).n || 0,
    started: (orders.find(o => o.path === "/order#started") || {}).n || 0, sent: (orders.find(o => o.path === "/order#sent") || {}).n || 0 },
    200, { "Cache-Control": "no-store" });
}

// ---------------------------------------------------------------- versions (preview only)
// The website's code lives on GitHub: the live site is built from LIVE_BRANCH, the preview
// from PREVIEW_BRANCH. These read and move those branches with a GitHub token (a secret on
// the preview Worker only). Nothing here touches the shop's data (orders, banners...).
const repoOf = env => env.GITHUB_REPO || "the-whimsical-pig/whimsical-pig";
const liveBranch = env => env.LIVE_BRANCH || "main";
const previewBranch = env => env.PREVIEW_BRANCH || "claude/kind-turing-6oczei";
async function gh(env, method, path, body) {
  const r = await fetch(`${env.GITHUB_API_BASE || "https://api.github.com"}/repos/${repoOf(env)}${path}`, {
    method, headers: { "Authorization": `Bearer ${env.GITHUB_TOKEN}`, "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "whimsical-pig-site", ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let data = null;
  try { data = await r.json(); } catch (e) {}
  return { ok: r.ok, status: r.status, data };
}
const ghError = r => `GitHub said ${r.status}${r.data && r.data.message ? ": " + r.data.message : ""}` +
  (r.status === 401 || r.status === 403 || r.status === 404 ? ". Check the GITHUB_TOKEN secret on the preview Worker (it needs Contents: Read and write on the repository)." : "");
const commitInfo = c => ({ sha: c.sha, short: c.sha.slice(0, 7), message: String((c.commit || {}).message || "").split("\n")[0].slice(0, 160),
  date: ((c.commit || {}).committer || {}).date || "" });
async function versionsInfo(env) {
  if (!env.GITHUB_TOKEN) return json({ setup: true, repo: repoOf(env) });
  const enc = encodeURIComponent;
  const [live, prev, cmp] = await Promise.all([
    gh(env, "GET", `/commits?sha=${enc(liveBranch(env))}&per_page=12`),
    gh(env, "GET", `/commits?sha=${enc(previewBranch(env))}&per_page=12`),
    gh(env, "GET", `/compare/${enc(liveBranch(env))}...${enc(previewBranch(env))}`),
  ]);
  for (const r of [live, prev, cmp]) if (!r.ok) return json({ error: ghError(r) }, 502);
  return json({
    repo: repoOf(env), liveBranch: liveBranch(env), previewBranch: previewBranch(env),
    live: live.data.map(commitInfo), preview: prev.data.map(commitInfo),
    waiting: (cmp.data.commits || []).map(commitInfo).reverse(),     // on preview, not live yet (newest first)
    liveOnly: cmp.data.behind_by || 0,                               // on live, not on preview
  }, 200, { "Cache-Control": "no-store" });
}
async function branchHead(env, branch) {
  const r = await gh(env, "GET", `/git/ref/heads/${branch}`);
  return r.ok ? r.data.object.sha : null;
}
// Everything on preview goes live: fast-forward when we can, otherwise a merge commit
async function goLive(request, env) {
  if (!env.GITHUB_TOKEN) return json({ error: "Add the GITHUB_TOKEN secret first." }, 400);
  const cmp = await gh(env, "GET", `/compare/${encodeURIComponent(liveBranch(env))}...${encodeURIComponent(previewBranch(env))}`);
  if (!cmp.ok) return json({ error: ghError(cmp) }, 502);
  if (!cmp.data.ahead_by) return json({ ok: true, nothing: true });
  if (cmp.data.status === "ahead") {
    const head = await branchHead(env, previewBranch(env));
    const r = await gh(env, "PATCH", `/git/refs/heads/${liveBranch(env)}`, { sha: head, force: false });
    if (!r.ok) return json({ error: ghError(r) }, 502);
    return json({ ok: true, count: cmp.data.ahead_by });
  }
  const r = await gh(env, "POST", "/merges", { base: liveBranch(env), head: previewBranch(env),
    commit_message: `Go live: ${cmp.data.ahead_by} change${cmp.data.ahead_by === 1 ? "" : "s"} from the preview site` });
  if (r.status === 409) return json({ error: "The live site and the preview both changed the same thing, so this needs a person to merge. Ask Claude to do it." }, 409);
  if (!r.ok && r.status !== 204) return json({ error: ghError(r) }, 502);
  return json({ ok: true, count: cmp.data.ahead_by });
}
// Put the live site (or the preview) back the way it was at an earlier version. This adds a
// new version on top that matches the old one exactly, so nothing is lost and it can be undone.
async function restoreVersion(request, env) {
  if (!env.GITHUB_TOKEN) return json({ error: "Add the GITHUB_TOKEN secret first." }, 400);
  const b = await readJson(request);
  const branch = b.site === "preview" ? previewBranch(env) : liveBranch(env);
  const sha = String(b.sha || "");
  if (!/^[0-9a-f]{40}$/.test(sha)) return json({ error: "Pick a version to go back to." }, 400);
  const [head, old] = await Promise.all([branchHead(env, branch), gh(env, "GET", `/git/commits/${sha}`)]);
  if (!head || !old.ok) return json({ error: old.ok ? "Couldn't read the site's current version." : ghError(old) }, 502);
  if (head === sha) return json({ ok: true, nothing: true });
  const cur = await gh(env, "GET", `/git/commits/${head}`);
  if (cur.ok && cur.data.tree.sha === old.data.tree.sha) return json({ ok: true, nothing: true });
  const made = await gh(env, "POST", "/git/commits", {
    message: `Restore the ${b.site === "preview" ? "preview" : "live"} site to ${sha.slice(0, 7)}: ${String(old.data.message || "").split("\n")[0].slice(0, 100)}`,
    tree: old.data.tree.sha, parents: [head] });
  if (!made.ok) return json({ error: ghError(made) }, 502);
  const r = await gh(env, "PATCH", `/git/refs/heads/${branch}`, { sha: made.data.sha, force: false });
  if (!r.ok) return json({ error: ghError(r) }, 502);
  return json({ ok: true, sha: made.data.sha });
}
// Preview only: empty the preview's test data (orders, custom orders, banners, photos, visits)
async function resetPreviewData(env) {
  if (!env.PREVIEW) return json({ error: "Only the preview site can be reset." }, 403);
  await env.DB.batch([
    "DELETE FROM request_file_parts", "DELETE FROM request_files", "DELETE FROM requests", "DELETE FROM shop_orders",
    "DELETE FROM site_photos", "DELETE FROM page_views", "DELETE FROM board_jobs", "DELETE FROM board_activity", "DELETE FROM kv WHERE key NOT IN ('catalog')",
  ].map(sql => env.DB.prepare(sql)));
  return json({ ok: true });
}

// ---------------------------------------------------------------- orders app
// The Order Board is its own app at its own address (orders.thewhimsicalpig.com, or
// whatever ORDERS_HOST is set to). There, the board is the home page and the public
// website's pages aren't shown. On the website's own address the board isn't linked
// anywhere; /board still opens it (handy on the preview site) and nothing else changes.
function isOrdersHost(url, env) {
  const want = String(env.ORDERS_HOST || "").toLowerCase();
  return want ? url.hostname === want : url.hostname.startsWith("orders.");
}
async function ordersApp(request, env, url, path) {
  if (path !== "/") return Response.redirect(url.origin + "/", 302);   // (only "/" reaches here; see run_worker_first)
  const page = await env.ASSETS.fetch(new Request(url.origin + "/board", request));
  const res = new Response(page.body, page);
  res.headers.set("X-Robots-Tag", "noindex, nofollow");
  res.headers.set("Cache-Control", "no-store");
  return res;
}

// ---------------------------------------------------------------- orders app: accounts
// Everyone on the team has their own login (email + password). The first account is made
// by someone who knows the shop's admin password, and is the Owner. Owners add and
// remove people and change settings; Staff use the board.
const ORDER_SESSION_DAYS = 30;
const ROLES = ["owner", "manager", "staff", "production"];
// What each person can do. A role sets the starting switches; an owner can change any
// switch for one person (users.perms, JSON). Owners can do everything, always.
//   money    see prices, totals, what's owed, and the Invoices page
//   invoice  make invoices
//   edit     add and remove orders, change customer details, due dates and notes
//   shopvox  make and change sales orders in shopVOX, add shopVOX notes, files and proofs
//   email    read and answer customer emails
//   settings change the reminder days
// Everyone who can log in can see the board, move orders along and tick off to-dos.
const PERMS = ["money", "invoice", "edit", "shopvox", "email", "settings"];
const ROLE_PERMS = {
  owner: PERMS,
  manager: PERMS,
  staff: ["edit", "shopvox", "email"],
  production: [],
};
function permsOf(u) {
  if (!u || u.role === "owner") return [...PERMS];
  if (u.perms) { try { const p = JSON.parse(u.perms); if (Array.isArray(p)) return p.filter(x => PERMS.includes(x)); } catch {} }
  return [...(ROLE_PERMS[u.role] || [])];
}
const can = (u, perm) => permsOf(u).includes(perm);
// An order card without prices, for people who don't see money
const jobFor = (u, j) => !j || can(u, "money") ? j : { ...j, total: null, balance: null, parts: (j.parts || []).map(it => ({ name: it.name, qty: it.qty, parts: (it.parts || []).map(x => ({ n: x.n, s: x.s, q: x.q, u: x.u })) })) };
// What an order is made of: [{ name, qty, price, cost, parts: [{ n name, s kind, q amount, u units, p price, c cost }] }]
function cleanParts(v) {
  const num = x => { const n = Number(x); return Number.isFinite(n) ? Math.round(n * 10000) / 10000 : 0; };
  return (Array.isArray(v) ? v : []).slice(0, 40).map(it => ({
    name: cleanText(it && it.name, 200), qty: num(it && it.qty) || 1, price: num(it && it.price), cost: num(it && it.cost),
    parts: (Array.isArray(it && it.parts) ? it.parts : []).slice(0, 30).map(x => ({ n: cleanText(x && x.n, 160), s: cleanText(x && x.s, 60), q: num(x && x.q), u: cleanText(x && x.u, 12), p: num(x && x.p), c: num(x && x.c) })).filter(x => x.n),
  })).filter(it => it.name);
}
// The last 40 changes to the team, shown on the Team page
async function logTeam(env, user, what) {
  const log = ((await kvGet(env, "team_log")) || {}).value || [];
  log.unshift({ who: user.name, what: String(what).slice(0, 200), at: new Date().toISOString() });
  await kvPut(env, "team_log", log.slice(0, 40), 0);
}
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function hashPassword(password, saltB64) {
  const salt = saltB64 ? Uint8Array.from(atob(saltB64.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0)) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 }, key, 256);
  return `pbkdf2$100000$${b64u(salt)}$${b64u(bits)}`;
}
async function checkPassword(password, stored) {
  const [, , salt, hash] = String(stored).split("$");
  if (!salt || !hash) return false;
  const again = (await hashPassword(password, salt)).split("$")[3];
  return timingSafeEqual(again, hash);
}
const sha256 = async s => b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const publicUser = u => ({ id: u.id, email: u.email, name: u.name, role: u.role, active: !!u.active, last_login: u.last_login,
  perms: permsOf(u), custom: !!u.perms && u.role !== "owner" });
const cleanEmail = v => String(v || "").trim().toLowerCase().slice(0, 160);
const passwordProblem = p => String(p || "").length < 8 ? "Passwords need at least 8 characters." : "";

async function currentUser(request, env) {
  const m = (request.headers.get("Cookie") || "").match(/(?:^|;\s*)wp_orders=([A-Za-z0-9_-]{20,})/);
  if (!m) return null;
  const row = await env.DB.prepare(`SELECT u.* FROM user_sessions s JOIN users u ON u.id = s.user_id
                                    WHERE s.token = ? AND s.expires > ? AND u.active = 1`).bind(await sha256(m[1]), Date.now()).first();
  return row || null;
}
async function startSession(env, user) {
  const raw = b64u(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO user_sessions (token, user_id, expires) VALUES (?, ?, ?)`).bind(await sha256(raw), user.id, Date.now() + ORDER_SESSION_DAYS * 86400_000),
    env.DB.prepare(`DELETE FROM user_sessions WHERE expires < ?`).bind(Date.now()),
    env.DB.prepare(`UPDATE users SET last_login = datetime('now') WHERE id = ?`).bind(user.id),
  ]);
  return json({ ok: true, user: publicUser(user) }, 200, {
    "Set-Cookie": `wp_orders=${raw}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${ORDER_SESSION_DAYS * 86400}`,
  });
}
async function tooManyTries(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  const fails = await env.DB.prepare(`SELECT COUNT(*) AS n FROM login_fails WHERE ip = ? AND at > ?`).bind(ip, Date.now() - 15 * 60_000).first();
  return fails.n >= LOGIN_TRIES;
}
async function noteFail(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  await env.DB.prepare(`INSERT INTO login_fails (ip, at) VALUES (?, ?)`).bind(ip, Date.now()).run();
}

async function logActivity(env, jobId, user, what) {
  await env.DB.prepare(`INSERT INTO board_activity (job_id, who, what) VALUES (?, ?, ?)`)
    .bind(jobId, user ? user.name || user.email : "shopVOX", String(what).slice(0, 300)).run();
}
const STAGE_NAMES = { quote: "Quote Sent", new: "New", proof: "Proof Sent", approved: "Approved", production: "Making It", ready: "Ready for Pickup", done: "Picked Up" };
function describeChange(a, b) {
  if (!a) return "";
  const out = [];
  if (a.stage !== b.stage) out.push(`moved it to ${STAGE_NAMES[b.stage] || b.stage}`);
  if (a.proof !== b.proof) out.push(`proof: ${b.proof || "not sent"}`);
  if (a.engraving !== b.engraving) out.push(`engraving: ${b.engraving || "none"}`);
  if (a.due !== b.due) out.push(`due date ${b.due || "removed"}`);
  if ((a.finish_on || "") !== (b.finish_on || "")) out.push(`completion date ${b.finish_on || "removed"}`);
  if (a.materials !== b.materials) out.push("updated materials");
  if (a.notes !== b.notes) out.push("edited notes");
  if (a.remind_on !== b.remind_on || a.remind_text !== b.remind_text) out.push(b.remind_on ? `set a reminder for ${b.remind_on}` : "cleared the reminder");
  if (a.called_at !== b.called_at && b.called_at) out.push("called the customer");
  for (const [k, l] of [["customer", "customer"], ["what", "description"], ["so", "SO #"], ["phone", "phone"], ["email", "email"]])
    if (a[k] !== b[k]) out.push(`changed ${l}`);
  return out.length ? out.join(", ").replace(/^./, c => c.toUpperCase()) : "";
}

async function ordersRoute(request, env, url, path, m) {
  await ensureSchema(env.DB);
  // The shop's logo, shown on the log-in screen too
  if (path === "/api/orders/brand/logo" && m === "GET") return bizLogo(request, env, m, null);
  // Not logged in yet
  if (path === "/api/orders/me" && m === "GET") {
    const user = await currentUser(request, env);
    const count = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM users`).first()).n;
    return json({ user: user && publicUser(user), firstRun: count === 0, business: bizPublic(await bizGet(env)) }, 200, { "Cache-Control": "no-store" });
  }
  if (path === "/api/orders/setup" && m === "POST") {
    const b = await readJson(request);
    if ((await env.DB.prepare(`SELECT COUNT(*) AS n FROM users`).first()).n) return json({ error: "The first account is already made. Log in instead." }, 400);
    if (await tooManyTries(request, env)) return json({ error: "Too many tries. Please wait 15 minutes." }, 429);
    if (!env.ADMIN_PASSWORD || !timingSafeEqual(String(b.shop_password || ""), env.ADMIN_PASSWORD)) { await noteFail(request, env); return json({ error: "That isn't the shop's admin password." }, 401); }
    const email = cleanEmail(b.email), name = cleanText(b.name, 80);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !name) return json({ error: "Add your name and email." }, 400);
    if (passwordProblem(b.password)) return json({ error: passwordProblem(b.password) }, 400);
    const user = await env.DB.prepare(`INSERT INTO users (email, name, role, pass) VALUES (?, ?, 'owner', ?) RETURNING *`).bind(email, name, await hashPassword(String(b.password))).first();
    return startSession(env, user);
  }
  if (path === "/api/orders/login" && m === "POST") {
    if (await tooManyTries(request, env)) return json({ error: "Too many tries. Please wait 15 minutes." }, 429);
    const b = await readJson(request);
    await new Promise(r => setTimeout(r, 300));
    const user = await env.DB.prepare(`SELECT * FROM users WHERE email = ? AND active = 1`).bind(cleanEmail(b.email)).first();
    if (!user || !(await checkPassword(String(b.password || ""), user.pass))) { await noteFail(request, env); return json({ error: "That email and password don't match." }, 401); }
    return startSession(env, user);
  }
  if (path === "/api/orders/logout" && m === "POST") {
    const raw = ((request.headers.get("Cookie") || "").match(/(?:^|;\s*)wp_orders=([A-Za-z0-9_-]{20,})/) || [])[1];
    if (raw) await env.DB.prepare(`DELETE FROM user_sessions WHERE token = ?`).bind(await sha256(raw)).run();
    return json({ ok: true }, 200, { "Set-Cookie": "wp_orders=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0" });
  }

  const user = await currentUser(request, env);
  if (!user) return json({ error: "Please log in." }, 401);
  const owner = user.role === "owner";
  const ownersOnly = () => json({ error: "Only an owner can do that." }, 403);
  const notAllowed = () => json({ error: "Your account isn't set up to do that. Ask the owner." }, 403);

  if (path === "/api/orders/password" && m === "POST") {
    const b = await readJson(request);
    if (!(await checkPassword(String(b.current || ""), user.pass))) return json({ error: "Your current password isn't right." }, 400);
    if (passwordProblem(b.password)) return json({ error: passwordProblem(b.password) }, 400);
    await env.DB.prepare(`UPDATE users SET pass = ? WHERE id = ?`).bind(await hashPassword(String(b.password)), user.id).run();
    return json({ ok: true });
  }
  if (path === "/api/orders/users" && m === "GET") {
    if (!owner) return ownersOnly();
    const { results } = await env.DB.prepare(`SELECT * FROM users ORDER BY active DESC, name`).all();
    const log = ((await kvGet(env, "team_log")) || {}).value || [];
    return json({ users: results.map(publicUser), perms: PERMS, roles: ROLE_PERMS, log });
  }
  if (path === "/api/orders/users" && m === "POST") {
    if (!owner) return ownersOnly();
    const b = await readJson(request), email = cleanEmail(b.email), name = cleanText(b.name, 80);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !name) return json({ error: "Add their name and email." }, 400);
    if (passwordProblem(b.password)) return json({ error: passwordProblem(b.password) }, 400);
    if (await env.DB.prepare(`SELECT id FROM users WHERE email = ?`).bind(email).first()) return json({ error: "Someone already has that email." }, 400);
    const u = await env.DB.prepare(`INSERT INTO users (email, name, role, pass) VALUES (?, ?, ?, ?) RETURNING *`)
      .bind(email, name, ROLES.includes(b.role) ? b.role : "staff", await hashPassword(String(b.password))).first();
    await logTeam(env, user, `Added ${name} as ${u.role}`);
    return json({ ok: true, user: publicUser(u) });
  }
  const um = path.match(/^\/api\/orders\/users\/(\d+)$/);
  if (um && m === "PUT") {
    if (!owner) return ownersOnly();
    const b = await readJson(request), id = +um[1];
    const target = await env.DB.prepare(`SELECT * FROM users WHERE id = ?`).bind(id).first();
    if (!target) return json({ error: "That account doesn't exist." }, 404);
    const sets = [], vals = [];
    if (b.name !== undefined) { sets.push("name = ?"); vals.push(cleanText(b.name, 80) || target.name); }
    if (b.role !== undefined && ROLES.includes(b.role)) { sets.push("role = ?", "perms = ?"); vals.push(b.role, ""); }   // a new role starts from its own switches
    if (b.perms !== undefined && b.role === undefined) {
      // null = back to the role's switches
      const list = Array.isArray(b.perms) ? PERMS.filter(x => b.perms.includes(x)) : null;
      sets.push("perms = ?"); vals.push(list ? JSON.stringify(list) : "");
    }
    if (b.active !== undefined) { sets.push("active = ?"); vals.push(b.active ? 1 : 0); }
    if (b.password) { if (passwordProblem(b.password)) return json({ error: passwordProblem(b.password) }, 400); sets.push("pass = ?"); vals.push(await hashPassword(String(b.password))); }
    if (!sets.length) return json({ error: "Nothing to change." }, 400);
    // Always keep at least one active owner
    const losingOwner = target.role === "owner" && target.active && ((b.role && b.role !== "owner") || b.active === false);
    if (losingOwner) {
      const n = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND active = 1 AND id != ?`).bind(id).first()).n;
      if (!n) return json({ error: "There has to be at least one owner." }, 400);
    }
    const stmts = [env.DB.prepare(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`).bind(...vals, id)];
    if (b.active === false || b.password) stmts.push(env.DB.prepare(`DELETE FROM user_sessions WHERE user_id = ?`).bind(id));
    await env.DB.batch(stmts);
    const after = await env.DB.prepare(`SELECT * FROM users WHERE id = ?`).bind(id).first();
    await logTeam(env, user, `Changed ${after.name}: ${[b.role !== undefined && "role " + after.role, b.perms !== undefined && "access " + (permsOf(after).join(", ") || "board only"),
      b.active !== undefined && (b.active ? "turned on" : "turned off"), b.password && "new password"].filter(Boolean).join(", ")}`);
    return json({ ok: true, user: publicUser(after) });
  }

  // Keys and logins (owners only)
  if (path === "/api/orders/keys" || path === "/api/orders/keys/test") return keysRoute(request, env, url, path, m, user);
  // Outlook email
  if (path.startsWith("/api/orders/mail/")) return mailRoute(request, env, url, path, m, user);
  // shopVOX: sales orders, notes, files, invoices, quotes
  if (path.startsWith("/api/orders/sv/")) return svRoute(request, env, url, path, m, user);
  // Website orders: add to an order that's already out, or "not an order"
  if (path.startsWith("/api/orders/web/")) return webRoute(request, env, path, m, user);
  // Files on the shop's NAS
  if (path.startsWith("/api/orders/files/")) return filesRoute(request, env, url, path, m, user);
  if (path.startsWith("/api/orders/designs/")) return designsRoute(request, env, url, path, m, user);

  // The board
  if (path === "/api/orders/board" && m === "GET") return listBoard(env, user);
  if (path === "/api/orders/board" && m === "POST") return can(user, "edit") ? saveBoardJob(request, env, 0, user) : notAllowed();
  if (path === "/api/orders/business" && m === "PUT") return user.role === "owner" ? bizSave(request, env, user) : notAllowed();
  if (path === "/api/orders/brand/logo" && (m === "PUT" || m === "DELETE")) return bizLogo(request, env, m, user);
  if (path === "/api/orders/board/settings" && m === "PUT") return can(user, "settings") ? saveBoardSettings(request, env) : notAllowed();
  if (path === "/api/orders/board/suppliers" && m === "PUT") return can(user, "settings") ? saveSuppliers(request, env) : notAllowed();
  if (path === "/api/orders/board/sync" && m === "POST")
  {
    // With webhooks on, shopVOX tells us about changes, so opening the app doesn't need to ask
    const now = (await readJson(request)).now, hooks = await svHooksOn(env);
    const r = await syncShopvox(env, { minGapSeconds: now ? 15 : hooks ? 12 * 3600 : 110 });
    return json(r.connected === false ? r : { ...r, ...(await svStatus(env)) }, 200, { "Cache-Control": "no-store" });
  }
  // Every order the shop ever made, brought in from shopVOX a page at a time (owner presses it once)
  if (path === "/api/orders/board/import" && m === "GET") return json(((await kvGet(env, "sv_import")) || {}).value || {});
  if (path === "/api/orders/board/import" && m === "POST") return can(user, "settings") ? importPast(request, env) : notAllowed();
  // Find any order, open or long done
  if (path === "/api/orders/board/find" && m === "GET") return findOrders(env, url, user);
  // Where proofs sent from shopVOX stand (approved or changes asked), checked at most every 30 minutes
  if (path === "/api/orders/board/proofs" && m === "GET") return can(user, "edit") ? json(await proofWatch(env, url.searchParams.get("fresh") === "1")) : notAllowed();
  // The link a customer opens to see their quote and answer it
  const qlm = path.match(/^\/api\/orders\/board\/(\d+)\/quote-link$/);
  if (qlm && m === "POST") return can(user, "edit") ? quoteLink(request, env, url, +qlm[1], user) : notAllowed();
  const plm = path.match(/^\/api\/orders\/board\/(\d+)\/proof-link$/);
  if (plm && m === "POST") {
    if (!can(user, "edit")) return notAllowed();
    const row = await env.DB.prepare(`SELECT id FROM board_jobs WHERE id = ?`).bind(+plm[1]).first();
    if (!row) return json({ error: "That order isn't on the board any more." }, 404);
    // A new link for each proof sent; older links say there's a newer one
    const token = b64u(crypto.getRandomValues(new Uint8Array(18)));
    await kvPut(env, "plink:" + token, { id: row.id, files: [], at: new Date().toISOString(), by: user.name || "" }, 0);
    await kvPut(env, "plink_last:" + row.id, token, 0);
    return json({ ok: true, token, url: `${url.origin}/p/${token}` });
  }
  const bm = path.match(/^\/api\/orders\/board\/(\d+)(\/activity)?$/);
  if (bm && bm[2] && m === "GET") {
    const { results } = await env.DB.prepare(`SELECT who, what, at FROM board_activity WHERE job_id = ? ORDER BY id DESC LIMIT 50`).bind(+bm[1]).all();
    return json({ activity: results });
  }
  if (bm && !bm[2] && m === "GET") {
    const r = await env.DB.prepare(`SELECT * FROM board_jobs WHERE id = ?`).bind(+bm[1]).first();
    return r ? json({ job: jobFor(user, boardRow(r)) }) : json({ error: "Not found" }, 404);
  }
  if (bm && !bm[2] && m === "PUT") return saveBoardJob(request, env, +bm[1], user);
  if (bm && !bm[2] && m === "DELETE") {
    if (!can(user, "edit")) return notAllowed();
    await env.DB.batch([env.DB.prepare(`DELETE FROM board_jobs WHERE id = ?`).bind(+bm[1]),
                        env.DB.prepare(`DELETE FROM board_activity WHERE job_id = ?`).bind(+bm[1])]);
    return json({ ok: true });
  }
  return json({ error: "Not found" }, 404);
}

// ---------------------------------------------------------------- order board
// board.html: every job on one screen, with its dates worked back from the due date.
// The dates are worked out on the page; the database keeps only what a person enters.
const BOARD_STAGES = ["quote", "new", "proof", "approved", "production", "ready", "done"];
const PROOF_STATES = ["", "not needed", "sent", "approved"];
const ENGRAVING_STATES = ["", "to send", "at engraver", "back"];
const MATERIAL_STATES = ["need", "ordered", "in"];
// ---- Suppliers: where the shop orders materials (changed in Settings & Help)
// "search" is the supplier's search address with {q} where the words go; "words" are things usually bought there, to guess the supplier.
const SUPPLIER_DEFAULTS = [
  { key: "intl", name: "International Moulding", url: "https://www.internationalmoulding.com/", search: "", phone: "", account: "", words: "", notes: "" },
  { key: "decor", name: "Decor Moulding", url: "https://decormoulding.com/", search: "", phone: "", account: "", words: "", notes: "" },
  { key: "omega", name: "Omega Moulding", url: "https://www.omegamoulding.com/", search: "", phone: "", account: "", words: "omega", notes: "" },
  { key: "sanmar", name: "SanMar", url: "https://www.sanmar.com/", search: "", phone: "", account: "", words: "shirt, t-shirt, tee, polo, hoodie, sweatshirt, jacket, hat, cap, beanie", notes: "" },
  { key: "marco", name: "Marco Awards Group", url: "https://www.marcoawardsgroup.com/", search: "", phone: "", account: "", words: "plaque, trophy, award, medal", notes: "" },
  { key: "cristall", name: "SM Cristall", url: "https://www.smcristall.com/", search: "", phone: "", account: "", words: "crystal", notes: "" },
  { key: "stahls", name: "Stahls", url: "https://www.stahls.com/", search: "", phone: "", account: "", words: "heat transfer, htv, heat press, transfer vinyl", notes: "" },
];
const supKey = k => /^[a-z0-9-]{1,40}$/.test(String(k || "")) ? String(k) : "";
async function getSuppliers(env) { const v = ((await kvGet(env, "suppliers")) || {}).value; return Array.isArray(v) ? v : SUPPLIER_DEFAULTS; }
const webAddr = u => { const t = cleanText(u, 400); return /^https?:\/\/[^\s]+$/i.test(t) ? t : ""; };
async function saveSuppliers(request, env) {
  const b = await readJson(request), seen = new Set(), out = [];
  for (const x of (Array.isArray(b.suppliers) ? b.suppliers : []).slice(0, 40)) {
    const name = cleanText(x && x.name, 80); if (!name) continue;
    let key = supKey(x.key) || name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "s";
    while (seen.has(key)) key = (key + "-2").slice(-40);
    seen.add(key);
    let search = webAddr(x.search);
    if (search && !search.includes("{q}")) search = /TEST/i.test(search) ? search.replace(/TEST/i, "{q}") : "";
    out.push({ key, name, url: webAddr(x.url), search, phone: cleanText(x.phone, 40), account: cleanText(x.account, 60), words: cleanText(x.words, 400), notes: cleanText(x.notes, 400) });
  }
  await kvPut(env, "suppliers", out, 0);
  return json({ ok: true, suppliers: out });
}
// Which supplier each material came from last time, so it's picked by itself next time
async function supRemember(env, list) {
  const picked = list.filter(m => m.supplier);
  if (!picked.length) return;
  const mem = ((await kvGet(env, "supplier_memory")) || {}).value || {};
  let changed = false;
  for (const m of picked) { const k = m.name.toLowerCase(); if (mem[k] !== m.supplier) { delete mem[k]; mem[k] = m.supplier; changed = true; } }
  if (!changed) return;
  const keys = Object.keys(mem); for (const k of keys.slice(0, Math.max(0, keys.length - 1500))) delete mem[k];
  await kvPut(env, "supplier_memory", mem, 0);
}
// How many work days before the due date each step should happen (changed on the board's Settings page)
const BOARD_DEFAULTS = { proof: 5, materials: 7, engraveOut: 7, engraveBack: 2, finish: 1, quoteFollow: 2, callAgain: 5 };
async function saveBoardSettings(request, env) {
  const b = await readJson(request), out = {};
  for (const k of Object.keys(BOARD_DEFAULTS)) {
    const n = Math.round(Number(b[k]));
    out[k] = Number.isFinite(n) && n >= 0 && n <= 60 ? n : BOARD_DEFAULTS[k];
  }
  await kvPut(env, "board_settings", out, 0);
  if (typeof b.webLeads === "boolean") await kvPut(env, "web_leads", { on: b.webLeads }, 0);
  return json({ ok: true, settings: { ...out, webLeads: await webLeadsOn(env) } });
}
const boardRow = r => ({ ...r, draft: (() => { try { return r.draft ? JSON.parse(r.draft) : null; } catch { return null; } })(), materials: (() => { try { return JSON.parse(r.materials); } catch { return []; } })(), parts: (() => { try { return r.parts ? JSON.parse(r.parts) : []; } catch { return []; } })() });

async function listBoard(env, user) {
  await kvPut(env, "app_seen", Date.now(), 0);   // the timed shopVOX check runs only while the app is in use
  const [{ results: jobs }, { results: web }] = await Promise.all([
    env.DB.prepare(`SELECT * FROM board_jobs WHERE id IN (${liveIds(14)})
                    ORDER BY CASE WHEN due = '' THEN 1 ELSE 0 END, due, id`).all(),
    // Website "Start an Order" requests from the last 60 days that aren't on an order yet
    env.DB.prepare(`SELECT id, ref, type, name, email, phone, needed_by, fulfill, unit, promo, summary, convert_key, created_at,
                      (SELECT COUNT(*) FROM request_files f WHERE f.request_id = requests.id) AS files FROM requests
                    WHERE status != 'done' AND created_at > datetime('now', '-60 days')
                      AND ref NOT LIKE 'WP-TEST-%' AND job_id IS NULL
                      AND id NOT IN (SELECT request_id FROM board_jobs WHERE request_id IS NOT NULL)
                    ORDER BY id DESC LIMIT 20`).all(),
  ]);
  // A sales order whose title has the website order number (WP-…) is that order: link it without asking
  const withRef = jobs.filter(j => /WP-/i.test(j.what || "")).sort((a, b) => (a.stage === "done") - (b.stage === "done") || b.id - a.id);
  for (let i = web.length - 1; i >= 0; i--) {
    const ref = String(web[i].ref || "").toUpperCase();
    const j = ref.length > 6 && withRef.find(j => String(j.what || "").toUpperCase().includes(ref));
    if (!j) continue;
    await env.DB.prepare(`UPDATE requests SET job_id = ? WHERE id = ? AND job_id IS NULL`).bind(j.id, web[i].id).run();
    web.splice(i, 1);
  }
  // Which orders came from the website, for a link to everything the customer sent
  const { results: linked } = await env.DB.prepare(`SELECT id, ref, convert_key, job_id AS jid FROM requests WHERE job_id > 0
      UNION ALL SELECT r.id, r.ref, r.convert_key, b.id AS jid FROM board_jobs b JOIN requests r ON r.id = b.request_id
      WHERE b.request_id > 0 AND COALESCE(r.job_id, 0) <= 0`).all();
  const fromWeb = {};
  for (const l of linked) if (l.jid) (fromWeb[l.jid] = fromWeb[l.jid] || []).push({ ref: l.ref, url: await webViewUrl(env, l) });
  const open = jobs.filter(j => j.stage !== "done");
  for (const w of web) {
    w.matches = webMatches(w, open);
    w.url = await webViewUrl(env, w);
    w.summary = String(w.summary || "").slice(0, 8000);
    delete w.convert_key;
  }
  const sync = shopvoxReady(env) ? ((await kvGet(env, "sv_sync")) || {}).value || {} : null;
  const settings = { ...BOARD_DEFAULTS, ...(((await kvGet(env, "board_settings")) || {}).value || {}) };
  const money = can(user, "money");
  const rows = jobs.map(boardRow).map(j => ({ ...(money ? j : { ...j, total: null, balance: null }), web: fromWeb[j.id] || [] }));
  settings.webLeads = await webLeadsOn(env);
  const suppliers = await getSuppliers(env), supMemory = ((await kvGet(env, "supplier_memory")) || {}).value || {};
  const events = can(user, "edit") ? (((await kvGet(env, "app_events")) || {}).value || []) : [];
  const business = bizPublic(await bizGet(env)), health = user.role === "owner" ? await connHealth(env, sync) : [];
  return json({ jobs: rows, web: can(user, "edit") ? web : [], events, today: todayNY(), shopvox: sync && (await svStatus(env, sync)), nas: nasReady(env), designs: !!env.SEARCH_URL, settings, suppliers, supMemory, me: publicUser(user), business, health }, 200, { "Cache-Control": "no-store" });
}

// ---- Website orders in the app
// Website orders show on Today, where they're added to an order or made a sales order.
// They also go to shopVOX as sales leads until the owner turns that off in Settings.
// On until the owner turns it off (that's how the shop heard about website orders before the app)
async function webLeadsOn(env) { const v = ((await kvGet(env, "web_leads")) || {}).value; return v ? !!v.on : true; }
// The page with every answer and photo the customer sent
async function webViewUrl(env, r) {
  if (!r.convert_key) {
    r.convert_key = randomKey();
    await env.DB.prepare(`UPDATE requests SET convert_key = ? WHERE id = ?`).bind(r.convert_key, r.id).run();
  }
  return `${env.SITE_URL || "https://thewhimsicalpig.com"}/api/order-view/${r.id}/${r.convert_key}`;
}
// Open orders that look like the same customer: same email, same phone, same name or unit
const normName = s => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const phone10 = s => String(s || "").replace(/\D/g, "").slice(-10);
function webMatches(w, open) {
  const email = String(w.email || "").trim().toLowerCase(), ph = phone10(w.phone), name = normName(w.name), unit = normName(w.unit);
  const out = [];
  for (const j of open) {
    const why = [];
    const emails = String(j.email || "").toLowerCase().split(/[,;\s]+/).filter(Boolean);
    if (email && emails.includes(email)) why.push("same email");
    if (ph.length === 10 && phone10(j.phone) === ph) why.push("same phone");
    const cust = normName(j.customer), contact = normName(j.contact);
    const has = (hay, n) => hay && (hay === n || ` ${hay} `.includes(` ${n} `));
    const last = name.split(" ").filter(w => w.length > 2).pop() || "";
    if (name.length > 3 && (has(cust, name) || has(contact, name))) why.push("same name");
    else if (last && name.includes(" ") && (has(cust, last) || has(contact, last))) why.push(`same last name (${last.replace(/^./, c => c.toUpperCase())})`);
    if (unit.length > 2 && cust && (has(cust, unit) || ` ${unit} `.includes(` ${cust} `))) why.push("same unit");
    if (why.length) out.push({ id: j.id, so: j.so, customer: j.customer, what: j.what, due: j.due, why });
  }
  return out.sort((a, b) => b.why.length - a.why.length).slice(0, 3);
}
// What the customer sent, as a note for the order
async function webNote(env, r) {
  return [`Website order ${r.ref}${r.type ? " · " + r.type : ""}`, `Everything they sent (answers and photos): ${await webViewUrl(env, r)}`,
    r.needed_by ? `Needed by: ${r.needed_by}` : null, r.fulfill ? `Pick up / ship: ${r.fulfill}` : null, r.promo ? `Code: ${r.promo}` : null, "", r.summary || ""]
    .filter(x => typeof x === "string").join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
// Put the customer's photos (and PDFs) on a shopVOX sales order
async function webPhotosToSv(env, requestId, svId) {
  const { results } = await env.DB.prepare(`SELECT id, name, mime, data FROM request_files WHERE request_id = ? ORDER BY id LIMIT 10`).bind(requestId).all();
  let sent = 0;
  for (const f of results) {
    if (!/^image\/|^application\/pdf$/.test(f.mime)) continue;
    const fd = new FormData();
    fd.append("file", new Blob([await fileBytes(env, f.id, f.data)], { type: f.mime }), f.name || "photo");
    const r = await svCall(env, "POST", `/sales_orders/${svId}/assets`, fd);
    if (r.ok) sent++;
  }
  if (sent) await svForget(env, "so:" + svId);
  return sent;
}
// ---- Files on the shop's NAS
// The ReadyNAS shares are served by rclone (WebDAV) on the always-on shop desktop, reached through a
// Cloudflare Tunnel at NAS_URL that only lets this app in (Access service token). The app shows them
// as a file browser: everyone can look and download, "edit" people can upload and make folders,
// the owner can rename and delete. Folder lists are kept for 3 minutes so clicking around is quick.
const nasReady = env => !!(env.NAS_URL && env.NAS_USER && env.NAS_PASS);
const NAS_HIDE = /^(\.ds_store|thumbs\.db|desktop\.ini|\.snapshot|\$recycle\.bin|#recycle)$|^\._|^~\$|\.lnk$/i;
const NAS_TYPES = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", bmp: "image/bmp",
  pdf: "application/pdf", ai: "application/pdf", svg: "image/svg+xml", txt: "text/plain; charset=utf-8", csv: "text/plain; charset=utf-8", mp4: "video/mp4", mov: "video/quicktime" };
// Shown in the page; anything else downloads (so nothing on the NAS can run as part of the app)
const NAS_INLINE = /^(image\/(jpeg|png|gif|webp|bmp|svg\+xml)|application\/pdf|text\/plain|video\/(mp4|quicktime))/;
function nasClean(p) {
  const parts = String(p || "").replace(/\\/g, "/").split("/").map(s => s.trim()).filter(s => s && s !== ".");
  if (parts.some(s => s === ".." || /[\x00-\x1f]/.test(s))) return null;
  return "/" + parts.join("/");
}
const nasParent = p => p.replace(/\/[^/]*$/, "") || "/";
const nasName = s => String(s || "").replace(/[\\/:*?"<>|\x00-\x1f]+/g, "-").replace(/^[.\s]+|[.\s]+$/g, "").slice(0, 150);
const nasHref = (env, p) => env.NAS_URL.replace(/\/+$/, "") + p.split("/").map(encodeURIComponent).join("/");
function nasHeaders(env, extra = {}) {
  const h = { Authorization: "Basic " + btoa(String.fromCharCode(...new TextEncoder().encode(`${env.NAS_USER}:${env.NAS_PASS}`))), ...extra };
  if (env.NAS_ACCESS_ID) { h["CF-Access-Client-Id"] = env.NAS_ACCESS_ID; h["CF-Access-Client-Secret"] = env.NAS_ACCESS_SECRET || ""; }
  return h;
}
class NasError extends Error {}
async function nasFetch(env, method, p, opts = {}) {
  let r;
  try { r = await fetch(nasHref(env, p) + (opts.slash && p !== "/" ? "/" : ""), { method, headers: nasHeaders(env, opts.headers), body: opts.body, redirect: "manual" }); }
  catch { throw new NasError("Couldn't reach the NAS. Is the shop desktop on?"); }
  if ([301, 302, 303, 307].includes(r.status) && /cloudflareaccess|cdn-cgi\/access/.test(r.headers.get("location") || ""))
    throw new NasError("The NAS connection didn't accept the app's tunnel access keys. An owner can fix it in Settings → Fix a problem → NAS files.");
  if (r.status === 401) throw new NasError("The NAS said the user name or password is wrong. An owner can type the new NAS password in Settings → Fix a problem → NAS files.");
  if (r.status === 502 || r.status === 503 || r.status === 530 || r.status === 1033) throw new NasError("Couldn't reach the NAS. Is the shop desktop on, and are the NAS service and the Cloudflare tunnel running?");
  return r;
}
const xmlText = s => String(s || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&");
function parseDav(xml, dir) {
  const out = [];
  for (const r of String(xml).split(/<(?:[\w-]+:)?response[\s>]/i).slice(1)) {
    const tag = n => { const m = r.match(new RegExp(`<(?:[\\w-]+:)?${n}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?${n}>`, "i")); return m ? xmlText(m[1]).trim() : ""; };
    let href = tag("href"); try { href = decodeURIComponent(href.replace(/^https?:\/\/[^/]+/, "")); } catch {}
    href = href.replace(/\/+$/, "") || "/";
    if (href === dir || href === dir.replace(/\/+$/, "")) continue;
    const name = href.split("/").pop();
    if (!name || NAS_HIDE.test(name) || (dir === "/" ? false : dir.split("/").length === 2 && /^snapshot$/i.test(name))) continue;
    const isDir = /<(?:[\w-]+:)?collection\b/i.test(r);
    const mod = Date.parse(tag("getlastmodified"));
    out.push({ name, dir: isDir, size: isDir ? null : Number(tag("getcontentlength")) || 0, modified: isFinite(mod) ? new Date(mod).toISOString() : "" });
  }
  return out.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name, "en", { numeric: true, sensitivity: "base" }));
}
const nasCacheKey = p => new Request("https://nas-list.cache/" + encodeURIComponent(p));
async function nasList(env, p, fresh = false) {
  const cache = caches.default, key = nasCacheKey(p);
  if (!fresh) { const hit = await cache.match(key); if (hit) return hit.json(); }
  const r = await nasFetch(env, "PROPFIND", p, { slash: true, headers: { Depth: "1", "Content-Type": "application/xml" },
    body: `<?xml version="1.0"?><propfind xmlns="DAV:"><prop><resourcetype/><getcontentlength/><getlastmodified/></prop></propfind>` });
  if (r.status === 404) throw new NasError("That folder isn't on the NAS any more.");
  if (r.status !== 207 && !r.ok) throw new NasError(`The NAS said no (${r.status}).`);
  const items = parseDav(await r.text(), p);
  await cache.put(key, new Response(JSON.stringify(items), { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=180" } }));
  return items;
}
const nasForget = async (...paths) => { for (const p of paths) await caches.default.delete(nasCacheKey(p)); };
// Previews come from the helper on the shop desktop (tools/nas-preview.ps1): small JPEGs it makes the way
// File Explorer makes thumbnails, so photos load fast and CorelDRAW / Wilcom files get a picture too
const NAS_THUMB_SIZES = [96, 320, 1600];
// Previews are made once and kept: in the R2 bucket bound as THUMBS (kept for good), or without it in Cloudflare's cache (kept up to 30 days per data center)
const KEEP_FOREVER = "private, max-age=31536000, immutable";
async function keptGet(env, key, cc = KEEP_FOREVER) {
  if (env.THUMBS) {
    const o = await env.THUMBS.get(key).catch(() => null);
    if (!o) return null;
    const status = Number(o.customMetadata?.status) || 200;
    return new Response(o.body, { status, headers: { "Content-Type": o.httpMetadata?.contentType || "image/jpeg", "Cache-Control": status === 200 ? cc : "private, max-age=86400", "X-Content-Type-Options": "nosniff" } });
  }
  const hit = await caches.default.match(new Request("https://kept.cache/" + key));
  return hit || null;
}
async function keptPut(env, key, body, type, status = 200) {
  if (env.THUMBS) return env.THUMBS.put(key, body, { httpMetadata: { contentType: type }, customMetadata: { status: String(status) } }).catch(() => {});
  await caches.default.put(new Request("https://kept.cache/" + key), new Response(body, { status, headers: { "Content-Type": type, "Cache-Control": "max-age=2592000" } }));
}

// ---- Pictures stored inside design files, read straight from the NAS (no CorelDRAW or Wilcom needed)
// CorelDRAW X4 and newer: a zip with metadata/thumbnails/thumbnail.bmp (and sometimes page previews).
// Older CorelDRAW: a RIFF file with the preview in its "DISP" part. Wilcom EMB and other Office-style
// (OLE) files: we look inside each part for a stored picture.
async function nasBytes(env, p, start, end) {
  const r = await nasFetch(env, "GET", p, { headers: { Range: end == null ? `bytes=-${start}` : `bytes=${start}-${end}` } });
  if (r.status !== 206 && r.status !== 200) { try { await r.body?.cancel(); } catch {} throw new NasError(`The NAS said no (${r.status}).`); }
  const total = Number(((r.headers.get("Content-Range") || "").split("/")[1]) || r.headers.get("Content-Length") || 0);
  const b = new Uint8Array(await r.arrayBuffer());
  if (r.status === 200 && end != null) return { bytes: b.subarray(start, end + 1), total: b.length, from: start };
  return { bytes: b, total, from: r.status === 200 ? 0 : (end == null ? total - b.length : start) };
}
const u16 = (b, i) => b[i] | (b[i + 1] << 8);
const u32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
const sigAt = (b, i, s) => s.every((c, k) => b[i + k] === c);
async function inflateRaw(data) {
  return new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer());
}
// A picture the browser can show, from raw bytes that start with one (PNG, JPEG, GIF, BMP) or a bare bitmap (DIB)
function asPicture(b) {
  if (!b || b.length < 32) return null;
  if (sigAt(b, 0, [0x89, 0x50, 0x4e, 0x47])) return { data: b, type: "image/png" };
  if (sigAt(b, 0, [0xff, 0xd8, 0xff])) return { data: b, type: "image/jpeg" };
  if (sigAt(b, 0, [0x47, 0x49, 0x46, 0x38])) return { data: b, type: "image/gif" };
  if (b[0] === 0x42 && b[1] === 0x4d && u32(b, 2) > 54) return { data: b, type: "image/bmp" };
  return dibAt(b, 0);
}
// A bare bitmap (BITMAPINFOHEADER without the file header): add the 14-byte header so browsers can show it
function dibAt(b, i) {
  if (u32(b, i) !== 40) return null;
  const w = u32(b, i + 4) | 0, h = Math.abs(u32(b, i + 8) | 0), planes = u16(b, i + 12), bits = u16(b, i + 14), comp = u32(b, i + 16);
  if (w < 8 || w > 4096 || h < 8 || h > 4096 || planes !== 1 || ![1, 4, 8, 16, 24, 32].includes(bits) || comp > 3) return null;
  const colors = u32(b, i + 32) || (bits <= 8 ? 1 << bits : 0);
  const head = 40 + colors * 4 + (comp === 3 ? 12 : 0);
  const size = head + (((w * bits + 31) >> 5) << 2) * h;
  if (i + size > b.length + 4) return null;
  const out = new Uint8Array(14 + size);
  out.set([0x42, 0x4d]); new DataView(out.buffer).setUint32(2, out.length, true); new DataView(out.buffer).setUint32(10, 14 + head, true);
  out.set(b.subarray(i, i + size), 14);
  return { data: out, type: "image/bmp" };
}
// Zip (CorelDRAW X4+): read the list at the end of the file, then just the preview picture
async function zipPicture(env, p, tail) {
  const t = tail.bytes;
  let e = -1;
  for (let i = t.length - 22; i >= 0; i--) if (u32(t, i) === 0x06054b50) { e = i; break; }
  if (e < 0) return null;
  const cdSize = u32(t, e + 12), cdOff = u32(t, e + 16);
  const cd = cdOff >= tail.from ? t.subarray(cdOff - tail.from, cdOff - tail.from + cdSize) : (await nasBytes(env, p, cdOff, cdOff + cdSize - 1)).bytes;
  let best = null;
  for (let i = 0; i + 46 <= cd.length && u32(cd, i) === 0x02014b50;) {
    const method = u16(cd, i + 10), csize = u32(cd, i + 20), usize = u32(cd, i + 24), nlen = u16(cd, i + 28), xlen = u16(cd, i + 30), clen = u16(cd, i + 32), off = u32(cd, i + 42);
    const name = new TextDecoder().decode(cd.subarray(i + 46, i + 46 + nlen));
    // Bigger page previews beat the small thumbnail
    const score = /\.(png|jpe?g|bmp)$/i.test(name) && /preview|thumbnail/i.test(name) ? (/thumbnail/i.test(name) ? 1 : 2) * 1e9 + usize : 0;
    if (score && csize < 12e6 && (method === 0 || method === 8) && (!best || score > best.score)) best = { name, method, csize, off, score };
    i += 46 + nlen + xlen + clen;
  }
  if (!best) return null;
  const lh = (await nasBytes(env, p, best.off, best.off + 30 + 1024 + best.csize - 1)).bytes;
  if (u32(lh, 0) !== 0x04034b50) return null;
  const start = 30 + u16(lh, 26) + u16(lh, 28);
  let data = lh.subarray(start, start + best.csize);
  if (best.method === 8) data = await inflateRaw(data);
  return asPicture(data);
}
// Older CorelDRAW (RIFF): the preview bitmap sits in the "DISP" part near the start
function riffPicture(head) {
  for (let i = 12; i + 8 < head.length; i++) {
    if (head[i] === 0x44 && head[i + 1] === 0x49 && head[i + 2] === 0x53 && head[i + 3] === 0x50) {   // "DISP"
      for (let k = i + 8; k < i + 24; k++) { const pic = dibAt(head, k); if (pic) return pic; }
    }
  }
  return null;
}
// Office-style container (OLE / Compound File): Wilcom EMB, older Office files
function cfbStreams(b) {
  if (!sigAt(b, 0, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return null;
  const ss = 1 << u16(b, 30), ms = 1 << u16(b, 32), nFat = u32(b, 44), dirStart = u32(b, 48), cutoff = u32(b, 56);
  const mfStart = u32(b, 60), nMf = u32(b, 64), difStart = u32(b, 68), nDif = u32(b, 72);
  const at = s => (s + 1) * ss, END = 0xfffffffa;
  const fatSecs = [];
  for (let i = 0; i < 109 && fatSecs.length < nFat; i++) fatSecs.push(u32(b, 76 + i * 4));
  for (let d = difStart, k = 0; k < nDif && d < END && at(d) + ss <= b.length; k++) {
    const per = ss / 4 - 1;
    for (let i = 0; i < per && fatSecs.length < nFat; i++) fatSecs.push(u32(b, at(d) + i * 4));
    d = u32(b, at(d) + per * 4);
  }
  const fat = [];
  for (const s of fatSecs) { if (at(s) + ss > b.length) break; for (let i = 0; i < ss / 4; i++) fat.push(u32(b, at(s) + i * 4)); }
  const read = (start, size, table, unit, base) => {
    const parts = []; let n = 0;
    for (let s = start, guard = 0; s < END && guard < 200000 && (size == null || n < size); guard++) {
      const o = base ? s * unit : at(s);
      const src = base || b; if (o + unit > src.length) break;
      parts.push(src.subarray(o, o + unit)); n += unit; s = table[s];
    }
    const out = new Uint8Array(n); let k = 0; for (const x of parts) { out.set(x, k); k += x.length; }
    return size == null ? out : out.subarray(0, size);
  };
  const dir = read(dirStart, null, fat, ss);
  const list = [];
  for (let i = 0; i + 128 <= dir.length; i += 128) {
    const nl = u16(dir, i + 64), type = dir[i + 66];
    if (!type || nl < 2) continue;
    let name = ""; for (let k = 0; k < nl - 2; k += 2) name += String.fromCharCode(u16(dir, i + k));
    list.push({ name, type, start: u32(dir, i + 116), size: u32(dir, i + 120) });
  }
  const root = list.find(x => x.type === 5);
  const mini = root ? read(root.start, root.size, fat, ss) : new Uint8Array(0);
  const mfat = []; if (nMf) { const raw = read(mfStart, null, fat, ss); for (let i = 0; i + 4 <= raw.length; i += 4) mfat.push(u32(raw, i)); }
  return list.filter(x => x.type === 2).map(x => ({ ...x,
    get: () => x.size < cutoff ? read(x.start, x.size, mfat, ms, mini) : read(x.start, x.size, fat, ss) }));
}
function cfbPicture(b) {
  const streams = cfbStreams(b);
  if (!streams) return null;
  // Parts named like a preview first, then the rest; the picture can start a little way into the part
  streams.sort((a, c) => (/thumb|preview|icon|image|bitmap|picture/i.test(c.name) ? 1 : 0) - (/thumb|preview|icon|image|bitmap|picture/i.test(a.name) ? 1 : 0));
  let best = null;
  for (const s of streams) {
    if (s.size < 64 || s.size > 8e6) continue;
    const d = s.get();
    for (let i = 0; i < Math.min(d.length - 32, 64); i++) {
      const pic = asPicture(d.subarray(i)) || dibAt(d, i);
      if (pic && (!best || pic.data.length > best.data.length)) best = pic;
      if (pic) break;
    }
  }
  return best;
}
// The picture inside a design file, or null
async function filePicture(env, p) {
  const ext = (p.match(/\.(\w+)$/) || [, ""])[1].toLowerCase();
  if (ext === "cdr" || ext === "cdt" || ext === "cmx") {
    const tail = await nasBytes(env, p, 65536);
    if (sigAt(tail.bytes, 0, [0x50, 0x4b]) || tail.total > tail.bytes.length) {
      const z = await zipPicture(env, p, tail).catch(() => null);
      if (z) return z;
    }
    const head = tail.from === 0 ? tail.bytes : (await nasBytes(env, p, 0, 262143)).bytes;
    return sigAt(head, 0, [0x52, 0x49, 0x46, 0x46]) ? riffPicture(head) : null;
  }
  if (["emb", "doc", "xls", "ppt", "pub", "vsd", "msg"].includes(ext)) {
    const all = await nasBytes(env, p, 0, 16 * 1048576 - 1);
    return cfbPicture(all.bytes);
  }
  return null;
}

// Follow the shop computer's own redirects (same address only, the Access key kept on each hop).
// A redirect to Cloudflare's login page means the lock really is blocking: that comes back as it is.
async function fetchSameHost(u, init, hops = 4) {
  let r = await fetch(u, { ...init, redirect: "manual" });
  for (let n = 0; n < hops && r.status >= 300 && r.status < 400; n++) {
    const loc = r.headers.get("location") || "";
    if (!loc || /cloudflareaccess|cdn-cgi\/access/.test(loc)) break;
    const next = new URL(loc, u), here = new URL(u);
    // Behind the tunnel the program may point at its own inside address (localhost, 192.168…) or at http://
    if (next.host !== here.host) {
      if (next.hostname === here.hostname || /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\])/.test(next.hostname)) { next.protocol = here.protocol; next.host = here.host; }
      else break;
    }
    if (next.protocol !== here.protocol) next.protocol = here.protocol;
    u = next.href;
    r = await fetch(u, { ...init, method: init.method === "POST" && [301, 302, 303].includes(r.status) ? "GET" : init.method, body: [307, 308].includes(r.status) ? init.body : undefined, redirect: "manual" });
  }
  return r;
}

// ---------- Design search: the shop's own search website on the shop computer (start_search_server.bat) ----------
// Reached through the Cloudflare tunnel (SEARCH_URL, locked by the same Access service token as the NAS).
// Only looking things up is passed on: moving, renaming and other changes stay on the shop computer.
// [method, path, who may] — "any": anyone logged in; "edit": people who can change orders
const DS_PASS = [
  ["GET", /^api\/(search|facets|synonyms|collections|review|missing|tree|actions|process|zip|nas\/search|nas\/status)$/, "any"],
  ["GET", /^api\/(similar|design)\/-?\d+$/, "any"],
  ["GET", /^(thumb\/-?\d+|file\/-?\d+\/\d+|download\/-?\d+\/\d+|nfile\/\d+|ndownload\/\d+)$/, "any"],
  ["POST", /^api\/(image|vote|collections)$/, "any"],
  ["POST", /^api\/(fav|note)\/\d+$/, "any"],
  ["POST", /^api\/collections\/\d+\/(rename|item)$/, "any"],
  ["POST", /^api\/(synonyms|upload|folder|process)$/, "edit"],
  ["POST", /^api\/(move|undo|review)\/-?\d+$/, "edit"],
  ["POST", /^api\/rename\/-?\d+\/\d+$/, "edit"],
];
async function designsRoute(request, env, url, path, m, user) {
  const rest = path.slice("/api/orders/designs/".length);
  if (!env.SEARCH_URL) return json({ error: "Design search isn't connected yet." }, 404);
  const rule = DS_PASS.find(([mm, re]) => mm === m && re.test(rest));
  if (!rule) return json({ error: "Not here." }, 404);
  if (rule[2] === "edit" && !can(user, "edit")) return json({ error: "Your account isn't set up to do that. Ask the owner." }, 403);
  const isThumb = rest.startsWith("thumb/");
  // ds3/: pictures kept before Dec 2026 could be empty ones; they're no longer used
  const key = isThumb ? `ds3/${rest}` : null;
  if (key) { const hit = await keptGet(env, key); if (hit) return hit; }
  const headers = { "X-User": user.name || "" };
  if (env.NAS_ACCESS_ID) { headers["CF-Access-Client-Id"] = env.NAS_ACCESS_ID; headers["CF-Access-Client-Secret"] = env.NAS_ACCESS_SECRET || ""; }
  if (m === "POST") headers["Content-Type"] = request.headers.get("Content-Type") || "";
  const long = /^(file|download|nfile|ndownload|api\/(zip|upload))/.test(rest);
  const down = "The design search on the shop computer isn't answering. Make sure that computer is on and Design Search is running.";
  let r;
  try {
    // A POST body can only be sent once, so only GETs follow redirects
    const init = { method: m, headers, body: m === "POST" ? request.body : undefined, signal: AbortSignal.timeout(long ? 300000 : 30000) };
    const u = `${env.SEARCH_URL.replace(/\/+$/, "")}/${rest}${url.search}`;
    r = m === "GET" ? await fetchSameHost(u, init) : await fetch(u, { ...init, redirect: "manual" });
  } catch { return json({ error: down }, 502); }
  if (r.status >= 300 && r.status < 400) {
    const loc = r.headers.get("location") || "";
    return json({ error: /cloudflareaccess|cdn-cgi\/access/.test(loc) ? "Design search is blocked by Cloudflare Access. Add its address to the NAS Access app."
      : `Design search sent the app somewhere else (${r.status}${loc ? " to " + loc.slice(0, 120) : ""}).` }, 502);
  }
  if ([502, 503, 504, 530].includes(r.status)) return json({ error: down }, 502);
  if (!r.ok) {
    let msg = "";
    try { const d = await r.json(); msg = typeof d.detail === "string" ? d.detail : ""; } catch {}
    return json({ error: msg || (r.status === 404 ? "That isn't there any more." : `Design search said no (${r.status}).`) }, r.status === 404 ? 404 : 502);
  }
  const out = new Headers({ "X-Content-Type-Options": "nosniff" });
  for (const h of ["Content-Type", "Content-Length", "Content-Disposition"]) { const v = r.headers.get(h); if (v) out.set(h, v); }
  const type = out.get("Content-Type") || "";
  // Files open on our own address: keep anything that isn't a PDF or a picture from running as a page
  if (/^(file|nfile)\//.test(rest) && !/^(application\/pdf|image\/(jpeg|png|gif|webp|bmp))/.test(type)) out.set("Content-Security-Policy", "sandbox");
  out.set("Cache-Control", isThumb ? KEEP_FOREVER : "no-store");
  if (key) {
    const body = await r.arrayBuffer();
    // A tiny picture is an empty one (Design Search hasn't made it yet): show it, but ask again next time
    if (body.byteLength >= 1500 && /^image\//.test(type || "image/jpeg")) await keptPut(env, key, body, type || "image/jpeg");
    else out.set("Cache-Control", "no-store");
    return new Response(body, { headers: out });
  }
  return new Response(r.body, { status: r.status, headers: out });
}

async function filesRoute(request, env, url, path, m, user) {
  if (!nasReady(env)) return json({ error: "The NAS isn't connected yet." }, 400);
  const p = nasClean(url.searchParams.get("path") || "/");
  if (p === null) return json({ error: "That isn't a NAS folder." }, 400);
  const owner = user.role === "owner";
  const notAllowed = () => json({ error: "Your account isn't set up to do that. Ask the owner." }, 403);
  try {
    if (path === "/api/orders/files/list" && m === "GET") {
      const items = await nasList(env, p, url.searchParams.get("fresh") === "1");
      return json({ path: p, items, thumbs: true, helper: !!env.NAS_PREVIEW_URL, may: { upload: can(user, "edit") && p !== "/", change: owner && p !== "/" } }, 200, { "Cache-Control": "no-store" });
    }
    if (path === "/api/orders/files/thumb" && m === "GET") {
      if (p.split("/").length < 3) return new Response("No preview", { status: 404 });
      const size = NAS_THUMB_SIZES.find(n => n >= (Number(url.searchParams.get("size")) || 96)) || 1600;
      const ext = (p.match(/\.(\w+)$/) || [, ""])[1].toLowerCase();
      const inFile = /^(cdr|cdt|cmx|emb)$/.test(ext);
      // Kept by the file's last-changed time, so a changed file gets a new preview and the old one is never asked for again
      const mod = url.searchParams.get("m") || "";
      const keyFor = n => `nas3/${n}/${encodeURIComponent(mod)}${p.split("/").map(encodeURIComponent).join("/")}`;
      const key = keyFor(size);
      const cc = mod ? KEEP_FOREVER : "private, max-age=2592000";
      const hit = await keptGet(env, key, cc) || (size === 96 ? await keptGet(env, keyFor(320), cc) : null);   // a list icon can use the bigger picture
      if (hit) return hit;
      const send = async (body, type, status, keepFor) => {
        // A tiny picture is an empty one (the shop computer couldn't draw it this time): don't keep it
        if (status === 200 && body && body.byteLength < (size <= 96 ? 900 : 2000)) keepFor = 0;
        const keepIt = status !== 200 || keepFor;
        const out = new Response(body, { status, headers: { "Content-Type": type, "Cache-Control": status === 200 && keepIt ? (mod ? KEEP_FOREVER : "private, max-age=2592000") : "no-store", "X-Content-Type-Options": "nosniff" } });
        if (keepFor) await keptPut(env, key, status === 200 ? body : "No preview", type, status);
        return out;
      };
      const askHelper = async () => {
        try {
          return await fetch(`${env.NAS_PREVIEW_URL.replace(/\/+$/, "")}/thumb?path=${encodeURIComponent(p)}&size=${size}`,
            { headers: nasHeaders(env), redirect: "manual", signal: AbortSignal.timeout(15000) });
        } catch { return null; }
      };
      // Embroidery files: the shop computer's EMB Thumbnails add-on draws them best, so ask it first
      let r = null;
      if (env.NAS_PREVIEW_URL && /^(emb|cst)$/.test(ext)) {
        r = await askHelper();
        if (r && r.status === 200) return send(await r.arrayBuffer(), "image/jpeg", 200, 2592000);
      }
      // 1. A picture saved inside the file itself (CorelDRAW, Wilcom)
      if (inFile) {
        const pic = await filePicture(env, p).catch(() => null);
        if (pic) return send(pic.data, pic.type, 200, 2592000);
      }
      // 2. The shop computer's preview (photos made small, and anything File Explorer can draw)
      if (env.NAS_PREVIEW_URL) {
        if (!r) r = await askHelper();
        if (r && r.status === 200) return send(await r.arrayBuffer(), "image/jpeg", 200, 2592000);
        // "No preview for this kind of file" is kept an hour; "not on the NAS" (or the helper couldn't get in) isn't kept
        if (r && r.status === 404) { const why = await r.text(); return send("No preview", "text/plain", 404, /kind of file/i.test(why) && mod ? 1 : 0); }
        try { await r?.body?.cancel(); } catch {}
        return send("The preview took too long", "text/plain", 504, 0);
      }
      return send("No preview", "text/plain", 404, 0);
    }
    if (path === "/api/orders/files/get" && m === "GET") {
      if (p === "/") return json({ error: "Pick a file." }, 400);
      const name = p.split("/").pop(), ext = (name.match(/\.(\w+)$/) || [, ""])[1].toLowerCase();
      const type = NAS_TYPES[ext] || "application/octet-stream";
      const range = request.headers.get("Range"), ver = url.searchParams.get("m") || "";
      // A file opened again (same version) comes from Cloudflare's copy instead of the shop's internet
      const key = !range && ver ? new Request(`https://nas-file.cache/${encodeURIComponent(ver)}${p.split("/").map(encodeURIComponent).join("/")}`) : null;
      const kept = key && await caches.default.match(key);
      const r = kept || await nasFetch(env, "GET", p, { headers: range ? { Range: range } : {} });
      if (r.status === 404) return json({ error: "That file isn't on the NAS any more." }, 404);
      if (!r.ok) return json({ error: `The NAS said no (${r.status}).` }, 502);
      const inline = url.searchParams.get("dl") !== "1" && NAS_INLINE.test(type);
      const h = new Headers({ "Content-Type": type, "Cache-Control": "private, max-age=300", "X-Content-Type-Options": "nosniff",
        "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}` });
      if (type !== "application/pdf") h.set("Content-Security-Policy", "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox");
      for (const k of ["Content-Length", "Content-Range", "Accept-Ranges", "Last-Modified"]) if (r.headers.get(k)) h.set(k, r.headers.get(k));
      if (key && !kept && r.status === 200 && Number(r.headers.get("Content-Length")) > 0 && Number(r.headers.get("Content-Length")) <= 25 * 1048576) {
        const body = await r.arrayBuffer();
        await caches.default.put(key, new Response(body, { headers: { "Content-Type": "application/octet-stream", "Content-Length": String(body.byteLength), "Cache-Control": "max-age=604800" } }));
        return new Response(body, { status: 200, headers: h });
      }
      return new Response(r.body, { status: r.status, headers: h });
    }
    if (path === "/api/orders/files/search" && m === "GET") {
      const words = String(url.searchParams.get("q") || "").toLowerCase().split(/\s+/).filter(w => w.length > 1).slice(0, 6);
      if (!words.length) return json({ error: "Type a word or two to look for." }, 400);
      // Look through this folder and the folders in it, closest first, up to 30 folder reads
      const queue = [[p, 0]], found = []; let read = 0, more = false;
      while (queue.length) {
        const [dir, depth] = queue.shift();
        if (read >= 30) { more = true; break; }
        let items; try { items = await nasList(env, dir); read++; } catch (e) { if (e instanceof NasError && read === 0) throw e; continue; }
        for (const it of items) {
          const full = (dir === "/" ? "" : dir) + "/" + it.name;
          if (words.every(w => it.name.toLowerCase().includes(w))) found.push({ ...it, path: full });
          if (it.dir && depth < 5) queue.push([full, depth + 1]);
        }
        if (found.length >= 150) { more = true; break; }
      }
      return json({ path: p, found: found.slice(0, 150), folders: read, more }, 200, { "Cache-Control": "no-store" });
    }
    if (m !== "POST") return json({ error: "Not found" }, 404);
    if (path === "/api/orders/files/upload") {
      if (!can(user, "edit") || p === "/") return notAllowed();
      const form = await request.formData();
      const have = new Set((await nasList(env, p, true)).map(i => i.name.toLowerCase()));
      const saved = [];
      for (const f of form.getAll("file")) {
        if (!f || typeof f === "string") continue;
        let name = nasName(f.name) || "photo.jpg";
        const [, stem, ext] = name.match(/^(.*?)(\.[^.]*)?$/);
        for (let n = 2; have.has(name.toLowerCase()); n++) name = `${stem} (${n})${ext || ""}`;
        const r = await nasFetch(env, "PUT", p + "/" + name, { body: f.stream(), headers: { "Content-Type": f.type || "application/octet-stream", "Content-Length": String(f.size) } });
        if (!r.ok) throw new NasError(`Couldn't save ${name} (${r.status}).`);
        have.add(name.toLowerCase()); saved.push(name);
      }
      await nasForget(p);
      return json({ ok: true, saved });
    }
    if (path === "/api/orders/files/mkdir") {
      if (!can(user, "edit") || p === "/") return notAllowed();
      const name = nasName((await readJson(request)).name);
      if (!name) return json({ error: "Give the folder a name." }, 400);
      const r = await nasFetch(env, "MKCOL", p + "/" + name);
      if (r.status === 405) return json({ error: "There's already something with that name here." }, 400);
      if (!r.ok) throw new NasError(`Couldn't make the folder (${r.status}).`);
      await nasForget(p);
      return json({ ok: true, path: p + "/" + name });
    }
    if (path === "/api/orders/files/rename") {
      if (!owner || p.split("/").length < 3) return notAllowed();   // not the shares themselves
      const b = await readJson(request);
      let name = nasName(b.name);
      if (!name) return json({ error: "Type the new name." }, 400);
      // A file keeps its file type (.EMB stays .EMB), whatever was typed at the end
      const ext = b.dir ? "" : (nasName(p).match(/(\.[A-Za-z0-9]{1,8})$/) || [, ""])[1];
      if (ext) {
        if (name.toLowerCase().endsWith(ext.toLowerCase())) name = name.slice(0, -ext.length);
        name = name.replace(/[ .]+$/, "");
        if (!name) return json({ error: "Type the new name." }, 400);
        name += ext;
      }
      const to = nasParent(p) + "/" + name;
      const r = await nasFetch(env, "MOVE", p, { headers: { Destination: nasHref(env, to), Overwrite: "F" } });
      if (r.status === 412) return json({ error: "There's already something with that name here." }, 400);
      if (!r.ok) throw new NasError(`Couldn't rename it (${r.status}).`);
      await nasForget(nasParent(p), p);
      return json({ ok: true, path: to });
    }
    if (path === "/api/orders/files/delete") {
      if (!owner || p.split("/").length < 3) return notAllowed();
      const b = await readJson(request);
      if (b.dir && (await nasList(env, p, true)).length) return json({ error: "Only empty folders can be deleted here. Move or delete what's inside first." }, 400);
      const r = await nasFetch(env, "DELETE", p + (b.dir ? "/" : ""));
      if (!r.ok && r.status !== 404) throw new NasError(`Couldn't delete it (${r.status}).`);
      await nasForget(nasParent(p), p);
      return json({ ok: true });
    }
    return json({ error: "Not found" }, 404);
  } catch (e) {
    if (e instanceof NasError) return json({ error: e.message }, 502);
    throw e;
  }
}

async function webRoute(request, env, path, m, user) {
  if (!can(user, "edit")) return json({ error: "Your account isn't set up to do that. Ask the owner." }, 403);
  const wm = path.match(/^\/api\/orders\/web\/(\d+)\/(link|dismiss|undo)$/);
  if (!wm || m !== "POST") return json({ error: "Not found" }, 404);
  const r = await env.DB.prepare(`SELECT * FROM requests WHERE id = ?`).bind(+wm[1]).first();
  if (!r) return json({ error: "That website order isn't here any more." }, 404);
  if (wm[2] === "dismiss") { await env.DB.prepare(`UPDATE requests SET job_id = -1 WHERE id = ?`).bind(r.id).run(); return json({ ok: true }); }
  if (wm[2] === "undo") { await env.DB.prepare(`UPDATE requests SET job_id = NULL WHERE id = ?`).bind(r.id).run(); return json({ ok: true }); }
  // Add it to an order that's already out
  const b = await readJson(request);
  const job = await env.DB.prepare(`SELECT * FROM board_jobs WHERE id = ?`).bind(Number(b.job_id) || 0).first();
  if (!job) return json({ error: "Pick the order to add it to." }, 400);
  const note = await webNote(env, r);
  const emails = [...new Set([...String(job.email || "").split(/[,;\s]+/).filter(Boolean), String(r.email || "").trim()].filter(Boolean))].join(", ");
  await env.DB.prepare(`UPDATE board_jobs SET email = ?, phone = CASE WHEN phone = '' THEN ? ELSE phone END, notes = ?, updated_at = datetime('now') WHERE id = ?`)
    .bind(emails.slice(0, 160), cleanText(r.phone, 40), `${job.notes ? job.notes + "\n\n" : ""}${note}`.slice(0, 4000), job.id).run();
  await env.DB.prepare(`UPDATE requests SET job_id = ? WHERE id = ?`).bind(job.id, r.id).run();
  await logActivity(env, job.id, user, `Added website order ${r.ref} to this order`);
  // The same note (and the photos) in shopVOX, so it's all in one place there too
  let sv = null;
  if (job.sv_id && shopvoxReady(env) && can(user, "shopvox")) {
    const n = await svCall(env, "POST", `/notes?work_order_id=${job.sv_id}`, { note: { content: svLong(note, 8000) } });
    const photos = b.photos === false ? 0 : await webPhotosToSv(env, r.id, job.sv_id);
    await svForget(env, "so:" + job.sv_id);
    sv = { note: n.ok, photos };
  }
  return json({ ok: true, sv });
}

// Without the "edit" switch, a person can move orders along and tick things off, but not
// change who it's for, what it is, when it's due or the notes.
const STEP_FIELDS = ["stage", "proof", "engraving", "materials", "called_at", "remind_on", "remind_text"];
async function saveBoardJob(request, env, id, user) {
  const b = await readJson(request);
  if (!can(user, "edit") && Object.keys(b).some(k => !STEP_FIELDS.includes(k))) return json({ error: "Your account can move orders along but not change their details. Ask the owner." }, 403);
  const fields = {}, set = (k, v) => { if (b[k] !== undefined) fields[k] = v; };
  set("so", cleanText(b.so, 30));
  set("customer", cleanText(b.customer, 120));
  set("phone", cleanText(b.phone, 40));
  set("email", cleanText(b.email, 160));
  set("what", cleanText(b.what, 300));
  if (b.folder !== undefined) fields.folder = b.folder ? (nasClean(b.folder) || "") : "";
  set("notes", String(b.notes ?? "").slice(0, 4000));
  if (b.due !== undefined) {
    if (b.due && !/^\d{4}-\d{2}-\d{2}$/.test(b.due)) return json({ error: "Pick a due date." }, 400);
    fields.due = b.due || "";
  }
  if (b.finish_on !== undefined) {
    if (b.finish_on && !/^\d{4}-\d{2}-\d{2}$/.test(b.finish_on)) return json({ error: "Pick a completion date." }, 400);
    fields.finish_on = b.finish_on || "";
  }
  if (b.parts !== undefined && can(user, "money")) fields.parts = JSON.stringify(cleanParts(b.parts));
  if (b.draft !== undefined && can(user, "edit")) {
    const d = b.draft && typeof b.draft === "object" ? JSON.stringify(b.draft) : "";
    if (d.length > 200000) return json({ error: "That draft is too big to save." }, 400);
    fields.draft = d;
  }
  if (b.stage !== undefined) {
    if (!BOARD_STAGES.includes(b.stage)) return json({ error: "Unknown step." }, 400);
    fields.stage = b.stage;
  }
  if (b.proof !== undefined) fields.proof = PROOF_STATES.includes(b.proof) ? b.proof : "";
  if (b.engraving !== undefined) fields.engraving = ENGRAVING_STATES.includes(b.engraving) ? b.engraving : "";
  if (b.materials !== undefined) {
    const list = (Array.isArray(b.materials) ? b.materials : []).slice(0, 30)
      .map(x => ({ name: cleanText(x && x.name, 120), status: MATERIAL_STATES.includes(x && x.status) ? x.status : "need", ...(supKey(x && x.supplier) ? { supplier: supKey(x.supplier) } : {}) }))
      .filter(x => x.name);
    fields.materials = JSON.stringify(list);
    await supRemember(env, list);
  }
  if (b.remind_on !== undefined) {
    if (b.remind_on && !/^\d{4}-\d{2}-\d{2}$/.test(b.remind_on)) return json({ error: "Pick a reminder date." }, 400);
    fields.remind_on = b.remind_on || "";
  }
  set("remind_text", cleanText(b.remind_text, 300));
  if (b.called_at !== undefined) fields.called_at = /^\d{4}-\d{2}-\d{2}$/.test(b.called_at || "") ? b.called_at : "";
  if (fields.stage) { fields.stage_at = todayNY(); if (fields.stage !== "ready") fields.called_at = ""; }
  if (b.request_id !== undefined && id === 0) fields.request_id = Number.isInteger(b.request_id) ? b.request_id : null;
  if (id !== 0 && Object.keys(fields).some(k => k !== "folder")) fields.sorted = 1;   // someone has looked at it: its to-dos count now

  if (id === 0) {
    if (!fields.customer && !fields.what) return json({ error: "Add a customer or what the order is." }, 400);
    const keys = Object.keys(fields);
    const row = await env.DB.prepare(`INSERT INTO board_jobs (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")}) RETURNING *`)
      .bind(...keys.map(k => fields[k])).first();
    await logActivity(env, row.id, user, "Added the order");
    if (row.request_id) await env.DB.prepare(`UPDATE requests SET job_id = ? WHERE id = ?`).bind(row.id, row.request_id).run();
    return json({ ok: true, job: jobFor(user, boardRow(row)) });
  }
  const keys = Object.keys(fields);
  if (!keys.length) return json({ error: "Nothing to change." }, 400);
  const before = await env.DB.prepare(`SELECT * FROM board_jobs WHERE id = ?`).bind(id).first();
  const row = await env.DB.prepare(`UPDATE board_jobs SET ${keys.map(k => k + " = ?").join(", ")}, updated_at = datetime('now') WHERE id = ? RETURNING *`)
    .bind(...keys.map(k => fields[k]), id).first();
  if (!row) return json({ error: "That order isn't on the board any more." }, 404);
  const said = describeChange(before, row);
  if (said) await logActivity(env, id, user, said);
  return json({ ok: true, job: jobFor(user, boardRow(row)) });
}

// ---------------------------------------------------------------- shopVOX -> Order Board
// Sales orders come onto the board by themselves (needs shopVOX's Advanced API add-on).
// To keep calls low, nothing checks shopVOX on a timer all day:
//   - opening the board (or coming back to it) checks, unless someone checked in the last 2 minutes
//   - every 30 minutes in shop hours, a scheduled check (scheduled() above)
//   - each check asks only for orders changed since the last one; a full list is the fallback
// shopVOX owns the SO #, customer, title, due date and its status; the board owns its own
// steps (proof, engraving, materials, notes). An order closed in shopVOX leaves the board.
const SV_PAGE = 200, SV_MAX_PAGES = 6;
const SV_CLOSED = /complete|closed|void|cancel|archiv/i;
function svPick(o, ...keys) {
  for (const k of keys) {
    const v = k.split(".").reduce((x, p) => x && x[p], o);
    if (v !== undefined && v !== null && v !== "" && typeof v !== "object") return String(v);
  }
  return "";
}
// Learn the shop's products from sales orders: name, type, how it's sold, its usual price and its custom fields (with the choices seen)
async function svLearn(env, orders) {
  const all = ((await kvGet(env, "sv_products")) || {}).value || {};
  const mats = ((await kvGet(env, "sv_materials")) || {}).value || {}, matsBefore = JSON.stringify(mats).length;
  // Each order counts once, however often it's read (opened again, or the past orders read twice)
  const seen = ((await kvGet(env, "sv_learned_ids")) || {}).value || {}, seenBefore = Object.keys(seen).length;
  // The product's shopVOX id (so a new order's item is linked to the real product): kept from every order read, counted or not
  let ids = 0;
  for (const o of orders) for (const l of (o && o.lineItems) || []) {
    const k = String(l.productName || "").trim().toLowerCase(), id = svId(l.productId);
    if (k && id && l.productType !== "Custom" && all[k] && all[k].id !== id && String(o.txnDate || "").slice(0, 10) >= (all[k].idAt || "")) { all[k].id = id; all[k].idAt = String(o.txnDate || "").slice(0, 10); ids++; }
  }
  orders = orders.filter(o => { const k = String((o && (o.id || o.txnNumber)) || "").slice(0, 40); if (!k || seen[k]) return false; seen[k] = 1; return true; });
  for (const o of orders) for (const l of (o && o.lineItems) || []) {
    if (l.parentLineItemId) continue;
    const product = String(l.productName || "").trim(); if (!product) continue;
    const k = product.toLowerCase(), when = String(o.txnDate || o.createdAt || "").slice(0, 10);
    const p = all[k] || (all[k] = { product, type: "", saleType: "", uom: "", taxable: true, price: null, n: 0, last: "", fields: {} });
    p.n++;
    if (/^\d{4}/.test(when)) { p.y = p.y || {}; p.y[when.slice(0, 4)] = (p.y[when.slice(0, 4)] || 0) + 1; }
    if (svId(l.productId) && l.productType !== "Custom" && when >= (p.idAt || "")) { p.id = l.productId; p.idAt = when; }
    if (!p.last || when >= p.last) {
      p.last = when; p.type = l.productType || p.type; p.saleType = l.saleType || p.saleType; p.uom = l.uom || p.uom; p.taxable = l.taxable !== false;
      const price = Number(l.priceInDollars); if (Number.isFinite(price) && price > 0) p.price = Math.round(price * 100) / 100;
    }
    // How shopVOX prices it: sizes, options and the parts (moulding, mats, glass, labor) it adds up
    const t = svTpl(l);
    if (t) {
      const prev = p.tpl && p.tpl.items ? p.tpl.items : [], newer = when >= (p.tplAt || "");
      const byKey = new Map(prev.map(x => [x.key, x]));
      for (const x of t.items) if (newer || !byKey.has(x.key)) byKey.set(x.key, x);
      const attrs = new Map(((p.tpl && p.tpl.attrs) || []).map(a => [a.n, a]));
      for (const a of t.attrs) if (newer || !attrs.has(a.n)) attrs.set(a.n, a);
      p.tpl = { pt: newer ? t.pt : (p.tpl && p.tpl.pt) || t.pt, attrs: [...attrs.values()].slice(0, 24), items: [...byKey.values()].slice(0, 40) };
      if (newer) p.tplAt = when;
      for (const x of l.lineItemPricing.pricingItems) svMatSeen(mats, x, when, String(o.id || o.txnNumber || "").slice(0, 8));
    }
    for (const f of l.customFields || []) {
      if (!f || !f.name) continue;
      const name = String(f.name).slice(0, 80), fd = p.fields[name] || (p.fields[name] = { type: f.type || "text_field", options: [] });
      const v = String(f.value ?? "").trim();
      if (v && /dropdown|select|radio/i.test(fd.type) && !fd.options.includes(v) && fd.options.length < 40) fd.options.push(v.slice(0, 120));
    }
  }
  const keys = Object.keys(all);
  if (keys.length > 400) keys.sort((a, b) => all[a].n - all[b].n).slice(0, keys.length - 400).forEach(k => delete all[k]);
  await kvPut(env, "sv_products", all, 0);
  const mk = Object.keys(mats);
  if (mk.length > 3000) mk.sort((a, b) => (mats[a].at || "").localeCompare(mats[b].at || "")).slice(0, mk.length - 3000).forEach(k => delete mats[k]);
  if (JSON.stringify(mats).length !== matsBefore) await kvPut(env, "sv_materials", mats, 0);
  if (Object.keys(seen).length !== seenBefore) await kvPut(env, "sv_learned_ids", seen, 0);
  return Object.keys(all).length;
}
const svNum = v => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
// One part of a product's shopVOX price (a material, a labor rate or a machine rate), as the app's calculator needs it
function svPart(x) {
  return {
    n: String(x.name || "").slice(0, 160), s: String(x.itemSubType || "").slice(0, 60), k: String(x.itemType || "").slice(0, 20),
    f: String(x.formula || "").slice(0, 30), xf: String(x.itemFormula || "").slice(0, 200), flt: String(x.filter || "").slice(0, 40),
    u: String(x.units || "").slice(0, 12), p: svNum(x.priceInDollars), co: svNum(x.costInDollars), m: svNum(x.multiplier) || 1,
    oc: svNum(x.otherChargeInDollars), sc: svNum(x.setupChargeInDollars), lc: svNum(x.laborChargeInDollars), mc: svNum(x.machineChargeInDollars),
    cw: x.calculateWastage ? 1 : 0, sw: svNum(x.sheetWidth), sh: svNum(x.sheetHeight), b: x.includeInBasePrice ? 1 : 0,
    pu: x.perUnit === false ? 0 : 1, pob: svNum(x.percentageOfBase), pn: String(x.partNumber || "").slice(0, 40),
  };
}
function svTpl(l) {
  const lp = l && l.lineItemPricing;
  if (!lp || !Array.isArray(lp.pricingItems) || !lp.pricingItems.length) return null;
  return {
    pt: String(lp.pricingType || "").toLowerCase().slice(0, 20),
    attrs: (lp.pricingAttributes || []).filter(a => a && a.name).slice(0, 24).map(a => ({
      n: String(a.name).slice(0, 40), l: String(a.attrLabel || a.name).slice(0, 90), t: /bool/i.test(a.type) ? "b" : "n", u: String(a.units || "").slice(0, 12),
    })),
    items: lp.pricingItems.slice(0, 40).map(x => ({ ...svPart(x), key: x.requirementId ? "r:" + x.requirementId : "i:" + String(x.name || "").toLowerCase().slice(0, 160), r: x.requirementId ? 1 : 0 })),
  };
}
// Sizes, options and dropdown picks for a line, in the shape shopVOX's own line items show them (lineItemPricing).
// shopVOX doesn't document taking these, so the app reads the order back afterwards to see what it kept.
function svPricingTry(it) {
  const mods = it.mods && typeof it.mods === "object" ? Object.entries(it.mods).slice(0, 30)
    .filter(([k]) => /^[A-Za-z_][\w]{0,40}$/.test(k)).map(([name, v]) => ({ name, value: typeof v === "boolean" ? v : String(v ?? "").slice(0, 30) })) : [];
  const picks = (Array.isArray(it.picks) ? it.picks : []).slice(0, 20).map(x => ({ name: cleanText(x && x.name, 160), requirement_name: cleanText(x && x.slot, 80), item_type: "Material" })).filter(x => x.name);
  if (!mods.length && !picks.length) return {};
  const pid = svId(it.sv_product_id);
  return {
    ...(pid ? { product_id: pid } : {}),
    line_item_pricing_attributes: { use_template: true, pricing_attributes: mods, pricing_attributes_attributes: mods, pricing_items: picks, pricing_items_attributes: picks },
  };
}
function svPlainLine(l) { const { product_id, line_item_pricing_attributes, ...rest } = l; return rest; }
function svPricingCheck(sent, o, refused) {
  const lines = (o && o.lineItems) || [];
  return sent.map((s, i) => {
    const l = lines.find(x => +x.position === i + 1) || lines[i] || {}, lp = l.lineItemPricing || {};
    const want = s.line_item_pricing_attributes ? s.line_item_pricing_attributes.pricing_attributes : [];
    const have = Object.fromEntries((lp.pricingAttributes || []).map(a => [a.name, a.value]));
    const sizes = want.length ? want.filter(a => String(have[a.name]) === String(a.value) && String(a.value) !== "" && a.value !== false).length : null;
    const picks = s.line_item_pricing_attributes ? s.line_item_pricing_attributes.pricing_items : [];
    const names = new Set((lp.pricingItems || []).map(x => String(x.name || "").toLowerCase()));
    return {
      item: s.name, refused: refused || "", product: !!l.productName, fields: (l.customFields || []).some(f => f.value),
      sizes, sizes_sent: want.filter(a => String(a.value) !== "" && a.value !== false).length,
      dropdowns: picks.filter(x => names.has(x.name.toLowerCase())).length, dropdowns_sent: picks.length,
      price_ok: Math.abs(Number(l.priceInDollars) - Number(s.price_in_dollars)) < 0.01, price_now: Number(l.priceInDollars),
    };
  });
}
// Every material seen on an order, with its price then: fills gaps in the price lists
function svMatSeen(mats, x, when, oid) {
  if (!x || x.itemType !== "Material" || !x.name || !(svNum(x.priceInDollars) > 0)) return;
  const k = String(x.name).toLowerCase().slice(0, 160), old = mats[k];
  // How often it's used (an order read again isn't counted twice), so the most used come first
  const again = old && old.o === oid;
  const n = ((old && old.c) || 0) + (again ? 0 : 1);
  const y = { ...((old && old.y) || {}) }; if (!again && /^\d{4}/.test(when)) y[when.slice(0, 4)] = (y[when.slice(0, 4)] || 0) + 1;
  if (old && (old.at || "") > when) { old.c = n; old.y = y; return; }
  const v = svPart(x); delete v.k; delete v.xf; delete v.flt; delete v.b; delete v.pu; delete v.pob;
  if (/^(Perimeter|Area|Unit)$/.test(v.f) === false && x.itemFormula) return;
  mats[k] = { ...v, at: when, c: n, o: oid, y };
}
const svList = d => Array.isArray(d) ? d : Object.values(d || {}).find(v => Array.isArray(v)) || [];
const svDate = v => { const m = String(v || "").match(/^(\d{4}-\d{2}-\d{2})/); return m ? m[1] : ""; };
function svOrder(o) {
  return {
    sv_id: svPick(o, "id", "uuid", "salesOrderId"),
    so: svPick(o, "txnNumber", "txn_number", "salesOrderNumber", "number", "documentNumber"),
    customer: svPick(o, "company.name", "customerName", "companyName", "primaryContact.name", "name"),
    what: svPlain(svPick(o, "title", "description")).replace(/\s+/g, " ") || (o.lineItemsCount ? `${o.lineItemsCount} item${o.lineItemsCount === 1 ? "" : "s"}` : ""),
    due: svDate(svPick(o, "dueDate", "due_date", "inHandsDate", "in_hands_date", "inHandDate", "dueAt", "productionDueDate")),
    email: svPick(o, "primaryContact.email", "contact.email", "customer.email", "email", "primaryContactEmail"),
    phone: svPick(o, "primaryContact.phone", "contact.phone", "customer.phone", "phone", "primaryContactPhone"),
    state: svPick(o, "workflowState", "workflow_state", "status", "state", "stage.name"),
    updated: svPick(o, "updatedAt", "updated_at", "modifiedAt"),
    company_id: svPick(o, "company.id", "companyId"),
    contact: svPick(o, "primaryContact.name", "contact.name", "primaryContactName"),
    total: o.totalPriceWithTaxInDollars ?? null, balance: o.balanceInDollars ?? null,
    ordered: svDate(svPick(o, "txnDate", "txn_date", "createdAt")),
  };
}
// Put one shopVOX sales order on the board, or bring its card up to date.
// A closed order that isn't on the board is left off, unless `force` (made from the app).
async function svUpsert(env, raw, force) {
  const o = svOrder(raw);
  if (!o.sv_id && !o.so) return { result: "" };
  const closed = SV_CLOSED.test(o.state);
  let have = o.sv_id ? await env.DB.prepare(`SELECT * FROM board_jobs WHERE sv_id = ? LIMIT 1`).bind(o.sv_id).first() : null;
  if (!have && o.so) have = await env.DB.prepare(`SELECT * FROM board_jobs WHERE so = ? AND sv_id = '' LIMIT 1`).bind(o.so).first();
  if (!have) {
    if (closed && !force) return { result: "" };
    const ins = await env.DB.prepare(`INSERT INTO board_jobs (sv_id, sv_state, so, customer, what, due, email, phone, company_id, total, balance, stage_at, sv_updated, sorted, contact, ordered) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
      .bind(o.sv_id, o.state, o.so, o.customer, o.what.slice(0, 300), o.due, o.email, o.phone, o.company_id, o.total, o.balance, todayNY(), o.updated || "", force ? 1 : 0, o.contact.slice(0, 120), o.ordered || todayNY()).first();
    if (!force) await logActivity(env, ins.id, null, "Came in from shopVOX");
    return { id: ins.id, result: "added" };
  }
  // shopVOX's own fields win; a blank from shopVOX never wipes what someone typed
  const next = {
    sv_id: o.sv_id || have.sv_id, sv_state: o.state || have.sv_state, so: o.so || have.so, customer: o.customer || have.customer,
    what: (o.what || have.what).slice(0, 300), due: o.due || have.due, email: have.email || o.email, phone: have.phone || o.phone,
    stage: closed && have.stage !== "done" ? "done" : have.stage,
    company_id: o.company_id || have.company_id, contact: (o.contact || have.contact || "").slice(0, 120), total: o.total ?? have.total, balance: o.balance ?? have.balance,
    sv_updated: o.updated || have.sv_updated, ordered: have.ordered || o.ordered || "",
  };
  // shopVOX's "last changed" time moved: the saved details of this order are old now
  if (o.updated && o.updated !== have.sv_updated && next.sv_id) await svForget(env, "so:" + next.sv_id);
  if (next.balance !== have.balance || next.total !== have.total) await svForget(env, "invoices");
  const keys = Object.keys(next).filter(k => next[k] !== have[k]);
  if (!keys.length) return { id: have.id, result: "" };
  await env.DB.prepare(`UPDATE board_jobs SET ${keys.map(k => k + " = ?").join(", ")}, updated_at = datetime('now') WHERE id = ?`)
    .bind(...keys.map(k => next[k]), have.id).run();
  if (keys.includes("stage")) await logActivity(env, have.id, null, "Closed in shopVOX, so it left the board");
  return { id: have.id, result: "changed" };
}

// ---- Past orders: every sales order in shopVOX, kept in the app so any of them can be found fast.
// One shopVOX call reads 200 orders. Closed ones (and any over a year old) go in as done, so the
// board doesn't fill up with old work; open recent ones go on the board as usual.
async function importPast(request, env) {
  if (!shopvoxReady(env)) return json({ error: "shopVOX isn't connected yet." }, 400);
  const page = Math.max(1, Math.min(500, Number((await readJson(request)).page) || 1));
  const r = await shopvoxCall(env, "GET", `/sales_orders?page=${page}&per_page=${SV_PAGE}`);
  await svCount(env, 1);
  if (r.status === 429) return json({ ok: true, slow: true, wait: Math.min(300, Math.max(30, r.retryAfter || 60)), more: true, page });
  if (!r.ok) return json({ error: shopvoxError(r) }, 502);
  const list = svList(r.data).map(raw => ({ raw, o: svOrder(raw) })).filter(x => x.o.sv_id);
  const have = new Set();
  for (let i = 0; i < list.length; i += 90) {
    const ids = list.slice(i, i + 90).map(x => x.o.sv_id);
    const { results } = await env.DB.prepare(`SELECT sv_id FROM board_jobs WHERE sv_id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all();
    for (const x of results) have.add(x.sv_id);
  }
  const yearAgo = new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 10);
  const add = [], fill = [];
  let added = 0;
  for (const { raw, o } of list) {
    const old = SV_CLOSED.test(o.state) || (o.ordered && o.ordered < yearAgo) || (!o.ordered && o.due && o.due < yearAgo);
    if (have.has(o.sv_id)) {
      if (o.ordered) fill.push(env.DB.prepare(`UPDATE board_jobs SET ordered = ? WHERE sv_id = ? AND ordered = ''`).bind(o.ordered, o.sv_id));
      continue;
    }
    if (!old) { const u = await svUpsert(env, raw); if (u.result === "added") added++; continue; }
    add.push(env.DB.prepare(`INSERT INTO board_jobs (sv_id, sv_state, so, customer, what, due, email, phone, company_id, total, balance, stage, stage_at, sv_updated, sorted, contact, ordered, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'done', ?, ?, 1, ?, ?, '2000-01-01 00:00:00')`)
      .bind(o.sv_id, o.state, o.so, o.customer, o.what.slice(0, 300), o.due, o.email, o.phone, o.company_id, o.total, o.balance, o.ordered || o.due || "", o.updated || "", o.contact.slice(0, 120), o.ordered || ""));
  }
  for (let i = 0; i < add.length; i += 50) await env.DB.batch(add.slice(i, i + 50));
  for (let i = 0; i < fill.length; i += 50) await env.DB.batch(fill.slice(i, i + 50));
  added += add.length;
  const prev = ((await kvGet(env, "sv_import")) || {}).value || {};
  const more = list.length >= Math.min(SV_PAGE, 100) && page < 500;
  const { n } = await env.DB.prepare(`SELECT COUNT(*) AS n FROM board_jobs WHERE sv_id != ''`).first();
  const st = { page, done: !more, at: Date.now(), added: (page === 1 ? 0 : prev.added || 0) + added, total: n };
  await kvPut(env, "sv_import", st, 0);
  return json({ ok: true, ...st, more, read: list.length });
}
async function findOrders(env, url, user) {
  const q = cleanText(url.searchParams.get("q"), 80);
  const year = /^\d{4}$/.test(url.searchParams.get("year") || "") ? url.searchParams.get("year") : "";
  const where = [], args = [];
  if (q) {
    const words = q.split(/\s+/).filter(Boolean).slice(0, 5);
    for (const w of words) {
      const like = "%" + w.replace(/[%_]/g, "") + "%";
      where.push(`(customer LIKE ? OR so LIKE ? OR what LIKE ? OR email LIKE ? OR contact LIKE ? OR phone LIKE ?)`);
      args.push(like, w.replace(/^#|^so/i, "") + "%", like, like, like, like);
    }
  }
  if (year) { where.push(`COALESCE(NULLIF(ordered, ''), due) LIKE ?`); args.push(year + "%"); }
  const { results } = await env.DB.prepare(`SELECT * FROM board_jobs ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY COALESCE(NULLIF(ordered, ''), due, '') DESC, id DESC LIMIT 80`).bind(...args).all();
  const imp = ((await kvGet(env, "sv_import")) || {}).value || {};
  let n = imp.total;
  if (!n) n = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM board_jobs`).first()).n;
  return json({ jobs: results.map(r => jobFor(user, boardRow(r))), count: n, imported: imp });
}

// ---- Webhooks: shopVOX tells us when something changes, so we don't have to keep asking.
// Set up in shopVOX: Account Settings → Webhook Endpoints → https://<site>/api/shopvox-webhook,
// and the Webhook key as the Secret SHOPVOX_WEBHOOK_KEY. While webhooks arrive, the timed
// checks drop to one safety check a day and saved order details are kept longer.
async function svHooksOn(env) {
  const h = ((await kvGet(env, "sv_hook")) || {}).value;
  return !!(h && h.last && Date.now() - h.last < 3 * 864e5);
}
async function svWebhook(request, env, ctx) {
  // 404/401 are "try later" to shopVOX: it neither retries nor turns the endpoint off
  if (!env.SHOPVOX_WEBHOOK_KEY || !shopvoxReady(env)) return json({ error: "Not set up" }, 404);
  const b = await readJson(request);
  if (!b || !timingSafeEqual(String(b.webhook_token || ""), env.SHOPVOX_WEBHOOK_KEY)) return json({ error: "Bad token" }, 401);
  const obj = String(b.event_object || ""), act = String(b.event_action || ""), ev = b.event || {};
  const id = svId(ev.id);
  const prev = ((await kvGet(env, "sv_hook")) || {}).value || {};
  await kvPut(env, "sv_hook", { last: Date.now(), count: (prev.count || 0) + 1, event: `${obj}:${act}` }, 0);
  if (obj === "work_order" && id) {
    if (act === "destroyed") {
      await svForget(env, "so:" + id);
      const job = await env.DB.prepare(`SELECT id, stage FROM board_jobs WHERE sv_id = ?`).bind(id).first();
      if (job && job.stage !== "done") {
        await env.DB.prepare(`UPDATE board_jobs SET stage = 'done', sv_state = 'Deleted', updated_at = datetime('now') WHERE id = ?`).bind(job.id).run();
        await logActivity(env, job.id, null, "Deleted in shopVOX, so it left the board");
      }
    } else ctx.waitUntil(svRefreshSoon(env, id).catch(e => console.error("shopVOX webhook", e)));
  } else if (obj === "invoice") {
    await svForget(env, "invoices");
  } else if (obj === "job" || obj === "job_step") {
    const so = ((await kvGet(env, "svjob:" + svId(ev.job_id || ev.id))) || {}).value || svId(ev.order_id || ev.orderId);
    if (so) await svForget(env, "so:" + so);
  } else if (obj === "quote") {
    await svForget(env, "quotes");
  }
  return json({ ok: true });
}
// shopVOX often sends a few updates in a row for one save: wait a moment, then ask once
async function svRefreshSoon(env, id) {
  const pend = await kvGet(env, "svpend:" + id);
  if (pend && pend.expires_at > Date.now()) return;
  await kvPut(env, "svpend:" + id, 1, 25);
  await new Promise(r => setTimeout(r, 12000));
  const r = await svCall(env, "GET", `/sales_orders/${id}`);
  if (!r.ok) return;
  const o = r.data.salesOrder || r.data;
  await svUpsert(env, o);
  // Keep the saved details, with the order part brought up to date
  const c = await kvGet(env, "svc:so:" + id);
  if (c && c.expires_at > Date.now())
    await kvPut(env, "svc:so:" + id, { ...c.value, order: svOrderView(o), at: Date.now() }, Math.max(60, Math.round((c.expires_at - Date.now()) / 1000)));
}
async function svStatus(env, sync) {
  const h = ((await kvGet(env, "sv_hook")) || {}).value || {};
  return { ...syncSummary(sync || ((await kvGet(env, "sv_sync")) || {}).value || {}), hooks: !!(h.last && Date.now() - h.last < 3 * 864e5), hookAt: h.last || 0 };
}

function syncSummary(s) {
  return { at: s.at || 0, ok: !!s.ok, error: s.error || "", added: s.added || 0, changed: s.changed || 0,
    month: s.month || "", calls: s.calls || 0 };
}

async function syncShopvox(env, { minGapSeconds = 120 } = {}) {
  if (!shopvoxReady(env)) return { connected: false };
  const prev = ((await kvGet(env, "sv_sync")) || {}).value || {};
  if (prev.at && Date.now() - prev.at < minGapSeconds * 1000) return { connected: true, skipped: true, ...syncSummary(prev) };
  // Claim this check first, so two open screens don't both ask shopVOX
  const month = todayNY().slice(0, 7);
  const state = { ...prev, at: Date.now(), month, calls: prev.month === month ? prev.calls || 0 : 0 };
  await kvPut(env, "sv_sync", state, 0);

  let calls = 0, orders = [], error = "";
  const fetchAll = async base => {
    const all = [];
    for (let page = 1; page <= SV_MAX_PAGES; page++) {
      const r = await shopvoxCall(env, "GET", `${base}${base.includes("?") ? "&" : "?"}page=${page}&per_page=${SV_PAGE}`);
      calls++;
      if (!r.ok) return { error: shopvoxError(r), status: r.status };
      const list = svList(r.data);
      all.push(...list);
      // Stop when shopVOX says that's all; if it doesn't say, a short page is the last one.
      // (If shopVOX caps pages below 200, a full 100 isn't taken as the end.)
      const st = (r.data && (r.data.stats || r.data.meta)) || {};
      const total = Number(st.totalCount ?? st.total_count ?? st.total);
      if (!list.length || (Number.isFinite(total) && total > 0 ? all.length >= total : list.length < SV_PAGE && list.length !== 100)) break;
    }
    return { list: all };
  };
  // shopVOX can't list "changed since", so each check reads orders by date and compares
  // each order's last-changed time with ours.
  // Quick check: orders dated in the last 60 days (one call of up to 200). Once an hour,
  // a deeper sweep of the last year also catches changes to older orders still open.
  const deep = !prev.deepAt || Date.now() - prev.deepAt > 3600e3;
  state.deepAt = deep ? Date.now() : prev.deepAt;
  const from = new Date(Date.now() - (deep ? 365 : 60) * 864e5).toISOString().slice(0, 10);
  { const r = await fetchAll(`/sales_orders?txn_date_from=${from}`); if (r.error) error = r.error; else orders = r.list; }

  let added = 0, changed = 0;
  if (!error) {
    for (const raw of orders) {
      const r = await svUpsert(env, raw);
      if (r.result === "added") added++;
      if (r.result === "changed") changed++;
    }
  }

  const done = {
    ...state, calls: state.calls + calls, ok: !error, error,
    // Next time, ask only for what changed after this check started (less a minute)
    added, changed, lastCalls: calls,
    fields: !error && orders[0] && typeof orders[0] === "object" ? Object.keys(orders[0]).slice(0, 80) : prev.fields || [],
  };
  await kvPut(env, "sv_sync", done, 0);
  return { connected: true, ...syncSummary(done) };
}

// ---------------------------------------------------------------- shopVOX inside the app
// Sales orders (with items), notes, files, invoices and quotes, worked on from the Order app.
// Reads are kept for a few minutes in kv ("svc:" keys) so opening the same order again,
// or two people looking, doesn't ask shopVOX again. Every call is added to the month's count.
async function svCount(env, n) {
  const s = ((await kvGet(env, "sv_sync")) || {}).value || {};
  const month = todayNY().slice(0, 7);
  await kvPut(env, "sv_sync", { ...s, month, calls: (s.month === month ? s.calls || 0 : 0) + n }, 0);
}
async function svCall(env, method, path, body) {
  const r = await shopvoxCall(env, method, path, body);
  await svCount(env, 1);
  return r;
}
async function svCached(env, key, seconds, fresh, load) {
  if (!fresh) { const c = await kvGet(env, "svc:" + key); if (c && c.expires_at > Date.now()) return { ...c.value, cached: true }; }
  const v = await load();
  if (!v.error) await kvPut(env, "svc:" + key, v, seconds);
  return v;
}
const svForget = (env, ...keys) => env.DB.batch(keys.map(k => env.DB.prepare(`DELETE FROM kv WHERE key = ?`).bind("svc:" + k)));
const svLong = (v, n) => String(v ?? "").replace(/\r/g, "").replace(/[\u0000-\u0009\u000b-\u001f]/g, " ").trim().slice(0, n);
const svMoney = v => { const n = Number(v); return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0; };
const svId = v => /^[0-9a-f-]{36}$/i.test(String(v || "")) ? String(v) : "";
const svDateIn = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : "";

const svName = v => !v ? "" : typeof v === "string" ? v : v.name || [v.firstName, v.lastName].filter(Boolean).join(" ") || v.initials || "";
const svAddr = a => !a ? "" : [a.name, a.street, a.street1, [a.city, a.state].filter(Boolean).join(", ") + (a.zip ? " " + a.zip : "")].map(x => String(x || "").trim()).filter(Boolean).join("\n");
// Everything shopVOX gives about a sales order, in plain words for the order window
// shopVOX keeps some text as web page code (<p><strong>…). Show it as plain words.
function svPlain(v) {
  let s = String(v ?? "");
  if (!/[<&]/.test(s)) return s;
  s = s.replace(/<br\s*\/?>/gi, "\n").replace(/<li[^>]*>/gi, "\n• ").replace(/<\/(p|div|h\d|li|tr|ul|ol)>/gi, "\n").replace(/<[^>]*>/g, "");
  s = s.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
       .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCodePoint(parseInt(n, 16)));
  return s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
// Clean every bit of free text in a saved order view (older saved copies too)
function svCleanView(v) {
  if (!v || !v.order) return v;
  const o = v.order;
  return { ...v,
    order: { ...o, title: svPlain(o.title), description: svPlain(o.description),
      items: (o.items || []).map(it => ({ ...it, name: svPlain(it.name), description: svPlain(it.description), fields: (it.fields || []).map(f => ({ ...f, value: svPlain(f.value) })) })) },
    notes: (v.notes || []).map(n => ({ ...n, text: svPlain(n.text) })),
    jobs: (v.jobs || []).map(j => ({ ...j, name: svPlain(j.name), design: svPlain(j.design), production: svPlain(j.production), bom: svPlain(j.bom), shipping: svPlain(j.shipping), install: svPlain(j.install) })),
  };
}
function svOrderView(o) {
  const charges = [["Setup", o.setupChargesInDollars], [o.miscChargesLabel || "Misc", o.miscChargesInDollars],
                   ["Shipping", o.shippingChargesInDollars], ["Finance", o.financeChargesInDollars]]
    .filter(([, v]) => Number(v)).map(([name, amount]) => ({ name, amount }));
  const contact = o.primaryContact || {};
  return {
    id: o.id, so: o.txnNumber, title: o.title || "", description: o.description || "", state: o.workflowState || "",
    date: svDate(o.txnDate), due: svDate(o.dueDate), inHand: svDate(o.inHandDate), ship: svDate(o.shippingDate),
    po: o.customerPoNumber || "", poDate: svDate(o.customerPoDate),
    customer: svName(o.company), contact: svName(contact),
    contactEmail: contact.email || contact.primaryEmail || "", contactPhone: contact.phone || contact.primaryPhone || "",
    salesRep: svName(o.primarySalesRep), projectManager: svName(o.projectManager), productionManager: svName(o.productionManager),
    designer: svName(o.designer), project: svName(o.project), createdBy: svName(o.createdBy), updatedBy: svName(o.updatedBy),
    created: o.createdAt || "", updated: o.updatedAt || "",
    terms: svName(o.termCode), shippingMethod: svName(o.shippingMethod), paymentMethod: svName(o.paymentMethod), tax: svName(o.tax),
    billing: svAddr(o.billingAddress), shipping: svAddr(o.shippingAddress),
    tags: (o.tags || []).map(svName).filter(Boolean),
    subtotal: o.totalPriceInDollars ?? null, taxTotal: o.totalTaxInDollars ?? null, total: o.totalPriceWithTaxInDollars ?? null,
    paid: o.totalPaymentsInDollars ?? null, balance: o.balanceInDollars ?? null, deposit: o.downpaymentPercent ?? null,
    charges, invoiced: !!o.invoiced, fullyInvoiced: !!o.fullyInvoiced,
    items: (o.lineItems || []).filter(l => !l.parentLineItemId).map(l => ({
      name: l.name || l.productName || "Item", product: l.productName || "", description: l.fullDescription || l.description || "",
      qty: l.quantity, uom: l.uom || "", price: l.priceInDollars ?? null, total: l.totalPriceInDollars ?? null,
      taxable: l.taxable !== false, state: l.workflowState || "",
      fields: (l.customFields || []).filter(f => f && f.name && f.value != null && f.value !== "").map(f => ({ name: f.name, value: String(f.value) })) })),
    related: (o.relatedTransactions || []).map(t => ({ kind: String(t.className || t.type || t.txnType || "").replace(/WorkOrder/, "Sales order"),
      number: t.txnNumber || t.number || "", state: t.workflowState || "", total: t.totalPriceWithTaxInDollars ?? null })),
    payments: (o.orderPayments || []).map(p => { const x = p.payment || p; return { amount: Number(p.orderPaymentAmount ?? x.amountInDollars ?? p.amountInDollars) || null,
      on: svDate(p.orderPaymentPaidOn || x.paidOn || x.createdAt || p.createdAt), how: svName(x.paymentMethod) || x.ccType || "", number: p.orderPaymentTxnNumber || x.txnNumber || x.checkNumber || "" }; }),
    signed: (o.signatures || []).length,
  };
}
// The same order with every price taken out, for people who don't see money
function svNoMoney(o) {
  const out = { ...o, subtotal: null, taxTotal: null, total: null, paid: null, balance: null, deposit: null, charges: [], payments: [],
    terms: "", paymentMethod: "", items: o.items.map(it => ({ ...it, price: null, total: null })),
    related: o.related.map(t => ({ ...t, total: null })), noMoney: true };
  return out;
}
const svJobView = j => ({
  id: j.id, name: j.name || "", line: j.lineNumber || "", state: j.workflowState || "", stage: j.currentStageName || "", step: j.currentStepName || "",
  due: svDate(j.dueDate), priority: j.priority || "", assigned: svName(j.assignedTo), designer: svName(j.designer), active: j.active !== false,
  proofing: !!j.requireProofing, proof: j.currentProofUrl || "", proofThumb: j.currentProofThumbnailUrl || "",
  design: j.designDetails || "", production: j.productionDetails || "", bom: j.bomDetails || "", shipping: j.shippingDetails || "", install: j.installDetails || "",
  last: j.lastEvent ? (typeof j.lastEvent === "string" ? j.lastEvent : svName(j.lastEvent) || j.lastEvent.description || "") : "", lastAt: j.lastEventAt || "",
});
const svListView = (o, kind) => ({
  id: o.id, number: o.txnNumber, title: o.title || o.name || "", customer: (o.company && o.company.name) || "",
  date: svDate(o.txnDate), due: svDate(o.dueDate || o.expiryDate), state: o.workflowState || "",
  total: o.totalPriceWithTaxInDollars ?? null, balance: o.balanceInDollars ?? null, kind,
  emailed: svDate(o.lastEmailedDate || (o.lastEmail && o.lastEmail.createdAt)),
});

// Put a shopVOX sales order on the board (or update the card that has it)
async function svToBoard(env, o, user, what) {
  const r = await svUpsert(env, o, true);
  if (what && r.id) await logActivity(env, r.id, user, what);
  return boardRow(await env.DB.prepare(`SELECT * FROM board_jobs WHERE id = ?`).bind(r.id).first());
}

async function svRoute(request, env, url, path, m, user) {
  if (!shopvoxReady(env)) return json({ error: "shopVOX isn't connected yet." }, 400);
  const fresh = url.searchParams.get("fresh") === "1";
  const fail = r => json({ error: shopvoxError(r) }, r.status === 422 || r.status === 404 ? 400 : 502);
  // Who may do what (see PERMS)
  const notAllowed = () => json({ error: "Your account isn't set up to do that. Ask the owner." }, 403);
  const isRead = m === "GET" && /^\/api\/orders\/sv\/sales_orders\/[0-9a-f-]{36}$/i.test(path);
  const isInvoice = /\/invoice$/.test(path) && m === "POST";
  const isList = m === "GET" && /^\/api\/orders\/sv\/(quotes|invoices)$/.test(path);
  if (isInvoice ? !can(user, "invoice") : isList ? !can(user, "money") : !isRead && !can(user, "shopvox")) return notAllowed();

  // The shop's products, learned from its shopVOX sales orders (shopVOX's API has no product list)
  if (path === "/api/orders/sv/products" && m === "GET") {
    const all = ((await kvGet(env, "sv_products")) || {}).value || {};
    const money = can(user, "money");
    const list = Object.values(all).sort((a, b) => b.n - a.n).map(p => ({ ...p, price: money ? p.price : null, tpl: money ? p.tpl || null : null }));
    return json({ products: list, learned: (((await kvGet(env, "sv_products_learned")) || {}).value || null) }, 200, { "Cache-Control": "no-store" });
  }
  // The shop's price lists (materials, products, options), loaded in Settings from shopVOX's CSV exports
  if (path === "/api/orders/sv/pricebook" && m === "GET") {
    const meta = ((await kvGet(env, "pb:meta")) || {}).value || null;
    // The lists are big: send them as stored, without unpacking them here (keeps the work per request small)
    const raw = async key => { const r = await env.DB.prepare(`SELECT value FROM kv WHERE key = ?`).bind(key).first(); return r ? r.value : ""; };
    let book = "null";
    if (meta) { const parts = await Promise.all(Array.from({ length: meta.parts }, (_, i) => kvGet(env, "pb:" + i))); book = parts.map(x => (x && x.value) || "").join("") || "null"; }
    const money = can(user, "money");
    // Without money permission: names only, no prices
    if (!money && book !== "null") {
      try { const b = JSON.parse(book); book = JSON.stringify({ materials: (b.materials || []).map(x => [x[0], x[1], x[2], x[3], 0, x[5], x[6], x[7], x[8], 0, 0, 0, 0, 0]), products: (b.products || []).map(x => [x[0], x[1], x[2], x[3], 0, x[5], x[6], x[7], x[8]]), mods: b.mods || [], templates: {} }); } catch { book = "null"; }
    }
    const seen = money ? (await raw("sv_materials")) || "{}" : "{}";
    return new Response(`{"meta":${JSON.stringify(meta)},"book":${book},"seen":${seen}}`, { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-cache" } });
  }
  if (path === "/api/orders/sv/pricebook" && m === "PUT") {
    if (!can(user, "settings")) return notAllowed();
    const b = await readJson(request);
    const str = (v, n) => String(v ?? "").slice(0, n), num = v => svNum(v);
    const materials = (Array.isArray(b.materials) ? b.materials : []).slice(0, 20000).filter(x => Array.isArray(x) && x[0])
      .map(x => [str(x[0], 160), str(x[1], 60), str(x[2], 60), str(x[3], 40), num(x[4]), str(x[5], 20), str(x[6], 12), num(x[7]), num(x[8]), x[9] ? 1 : 0, num(x[10]), num(x[11]), num(x[12]), num(x[13]), num(x[14])]);
    const products = (Array.isArray(b.products) ? b.products : []).slice(0, 3000).filter(x => Array.isArray(x) && x[0])
      .map(x => [str(x[0], 160), str(x[1], 60), str(x[2], 60), str(x[3], 20), num(x[4]), str(x[5], 20), str(x[6], 20), x[7] ? 1 : 0, str(x[8], 30)]);
    const mods = (Array.isArray(b.mods) ? b.mods : []).slice(0, 500).filter(x => Array.isArray(x) && x[0]).map(x => [str(x[0], 40), str(x[1], 90), x[2] === "b" ? "b" : "n", str(x[3], 12)]);
    let templates = b.templates && typeof b.templates === "object" && !Array.isArray(b.templates) ? b.templates : {};
    if (JSON.stringify(templates).length > 600000) templates = {};
    if (!materials.length && !products.length && !mods.length && !Object.keys(templates).length) return json({ error: "Nothing to load: pick the files shopVOX exported." }, 400);
    const text = JSON.stringify({ materials, products, mods, templates });
    const size = 400000, parts = Math.ceil(text.length / size);
    for (let i = 0; i < parts; i++) await kvPut(env, "pb:" + i, text.slice(i * size, (i + 1) * size), 0);
    const meta = { at: Date.now(), by: user.name || "", parts, materials: materials.length, products: products.length, mods: mods.length, templates: Object.keys(templates).length };
    await kvPut(env, "pb:meta", meta, 0);
    return json({ ok: true, meta });
  }
  // Read past sales orders (20 at a time) to learn the products, their fields and prices
  if (path === "/api/orders/sv/products/learn" && m === "POST") {
    if (!can(user, "settings")) return notAllowed();
    // Up to 150 pages (3,000 orders). Orders already read are skipped, so pressing it again costs few shopVOX calls.
    const body = await readJson(request), page = Math.max(1, Math.min(150, Number(body.page) || 1));
    // Count again from scratch (adds the per-year counts, so this year's favorites come first)
    if (page === 1 && body.fresh) await kvPut(env, "sv_learned_ids", {}, 0);
    const r = await svCall(env, "GET", `/sales_orders?page=${page}&per_page=20`);
    // shopVOX says "slow down" (429): tell the page how long to wait, then it carries on by itself
    const slow = x => json({ ok: true, slow: true, wait: Math.min(300, Math.max(30, x.retryAfter || 60)), more: true, page });
    if (r.status === 429) return slow(r);
    if (!r.ok) return fail(r);
    const listed = svList(r.data), seen = ((await kvGet(env, "sv_learned_ids")) || {}).value || {};
    // The first full read starts the counts fresh (earlier reads counted some orders twice)
    if (page === 1 && !Object.keys(seen).length) {
      const all = ((await kvGet(env, "sv_products")) || {}).value || {}, mats = ((await kvGet(env, "sv_materials")) || {}).value || {};
      for (const p of Object.values(all)) { p.n = 0; p.y = {}; }
      for (const x of Object.values(mats)) { x.c = 0; x.o = ""; x.y = {}; }
      await kvPut(env, "sv_products", all, 0); await kvPut(env, "sv_materials", mats, 0);
    }
    const cutoff = (+todayNY().slice(0, 4) - 3) + todayNY().slice(4);
    const ids = listed.filter(o => { const d = svDate(svPick(o, "txnDate", "txn_date", "createdAt")); return !d || d >= cutoff; }).map(o => o.id).filter(svId).filter(id => !seen[String(id).slice(0, 40)]);
    // A few at a time, so shopVOX isn't asked for 20 orders at once
    const full = []; let hit = null;
    for (let i = 0; i < ids.length && !hit; i += 4) {
      const got = await Promise.all(ids.slice(i, i + 4).map(id => shopvoxCall(env, "GET", `/sales_orders/${id}`)));
      for (const x of got) { if (x.status === 429) hit = x; else full.push(x); }
    }
    await svCount(env, full.length + (hit ? 1 : 0));
    const n = await svLearn(env, full.filter(x => x.ok).map(x => x.data.salesOrder || x.data));
    if (hit) return slow(hit);
    const read = Object.keys(seen).length + ids.length;
    const more = listed.length === 20 && page < 150;
    await kvPut(env, "sv_products_learned", { at: Date.now(), pages: page, orders: read, done: !more, v: 2 }, 0);
    return json({ ok: true, orders: listed.length, fetched: ids.length, read, products: n, more });
  }

  // Customers, for the "who is it for" box (kept a day per search)
  if (path === "/api/orders/sv/customers" && m === "GET") {
    const q = cleanText(url.searchParams.get("q"), 60);
    if (q.length < 2) return json({ customers: [] });
    return json(await svCached(env, "co:" + q.toLowerCase(), 86400, false, async () => {
      const r = await svCall(env, "GET", `/companies?name=${encodeURIComponent(q)}&active=true&per_page=15`);
      return r.ok ? { customers: svList(r.data).map(c => ({ id: c.id, name: c.name })) } : { error: shopvoxError(r) };
    }));
  }

  // One customer's details, to fill in a new order: phone, email, contacts, address, notes (kept a day)
  const cm = path.match(/^\/api\/orders\/sv\/customers\/([0-9a-f-]{36})$/i);
  if (cm && m === "GET") {
    const id = cm[1];
    return json(await svCached(env, "coid:" + id, 86400, url.searchParams.get("fresh") === "1", async () => {
      const r = await svCall(env, "GET", `/companies/${id}`);
      if (!r.ok) return { error: shopvoxError(r) };
      const c = r.data.company || r.data, t = v => v == null ? "" : String(v).trim();
      const contacts = (c.contacts || []).filter(x => x && x.id).slice(0, 30).map(x => ({ id: x.id, name: t(x.name), title: t(x.title), email: t(x.email), phone: t(x.phoneWithExt || x.phone) }));
      const main = contacts.find(x => x.id === c.primaryContactId) || contacts[0] || null;
      const a = (c.addresses || [])[0] || null;
      return {
        id: c.id, name: t(c.name), phone: t(c.phoneWithExt || c.primaryPhone), email: t(c.primaryEmail), contact_id: main ? main.id : "", contacts,
        address: a ? [t(a.street), t(a.street1), [t(a.city), t(a.state), t(a.zip)].filter(Boolean).join(" ")].filter(Boolean).join(", ") : "",
        notes: t(c.specialNotes).slice(0, 500), terms: t(c.termCodeName), tax_exempt: c.taxable === false,
      };
    }), 200, { "Cache-Control": "no-store" });
  }

  // Add a contact person to a customer in shopVOX
  const ccm = path.match(/^\/api\/orders\/sv\/customers\/([0-9a-f-]{36})\/contacts$/i);
  if (ccm && m === "POST") {
    const b = await readJson(request), name = cleanText(b.name, 120);
    if (!name) return json({ error: "Type the contact's name." }, 400);
    const email = cleanText(b.email, 160);
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: "That email doesn't look right." }, 400);
    const contact = { name, company_id: ccm[1] };
    for (const k of ["email", "phone", "title"]) { const v = cleanText(b[k], k === "email" ? 160 : 60); if (v) contact[k] = v; }
    const r = await svCall(env, "POST", "/contacts", { contact });
    if (!r.ok) return fail(r);
    const c = r.data.contact || r.data;
    await svForget(env, "coid:" + ccm[1]);
    return json({ ok: true, contact: { id: c.id, name: c.name || name, title: c.title || contact.title || "", email: c.email || contact.email || "", phone: c.phone || contact.phone || "" } });
  }

  // New sales order, with its items (shopVOX only takes items when the order is made)
  if (path === "/api/orders/sv/sales_orders" && m === "POST") {
    const b = await readJson(request);
    const known = ((await kvGet(env, "sv_products")) || {}).value || {};
    const items = (Array.isArray(b.items) ? b.items : []).slice(0, 60).map((it, i) => {
      // A product the app learned from orders, else one from the shop's price lists (the app sends how it's sold)
      const p = known[String(it.product || "").toLowerCase()] || (cleanText(it.product, 160) ? { product: cleanText(it.product, 160), type: "Product",
        saleType: cleanText(it.sale_type, 30) || "In House", uom: cleanText(it.uom, 20) || "Each" } : null);
      const fields = it.fields && typeof it.fields === "object" ? Object.entries(it.fields).slice(0, 40)
        .map(([name, value]) => ({ name: cleanText(name, 80), value: svLong(value, 1000) })).filter(f => f.name && f.value) : [];
      return {
        name: cleanText(it.name, 200), description: svLong(it.description, 4000), position: i + 1,
        quantity: Number(it.qty) > 0 ? Number(it.qty) : 1, price_in_dollars: svMoney(it.price), taxable: it.taxable !== false,
        ...(p ? { product_name: p.product, ...(p.type ? { product_type: p.type } : {}), ...(p.saleType ? { sale_type: p.saleType } : {}), ...(p.uom ? { uom: p.uom } : {}) } : {}),
        ...(fields.length ? { custom_fields: fields } : {}),
        // The real product, so shopVOX links it (with its fields and job) instead of making a one-off custom item
        ...(svId(it.sv_product_id) || svId(p && p.id) ? { product_id: svId(it.sv_product_id) || svId(p && p.id) } : {}),
        ...(b.send_pricing ? svPricingTry(it) : {}),
      };
    }).filter(it => it.name);
    const companyId = svId(b.company_id), name = cleanText(b.customer, 120);
    if (!companyId && !name) return json({ error: "Pick or type the customer." }, 400);
    const so = {
      title: cleanText(b.what, 200), description: svLong(b.description, 4000),
      ...(companyId ? { company_id: companyId } : { company_name: name }),
      ...(companyId && svId(b.contact_id) ? { primary_contact_id: b.contact_id } : {}),
      ...(svDateIn(b.due) ? { due_date: b.due } : {}), ...(cleanText(b.po, 60) ? { customer_po_number: cleanText(b.po, 60) } : {}),
      txn_date: todayNY(), line_items: items,
    };
    let r = await svCall(env, "POST", "/sales_orders", { sales_order: so }), pricingRefused = "";
    // shopVOX said no to the product links, sizes or dropdowns: make the order without them, so it's never lost
    if (!r.ok && (b.send_pricing || so.line_items.some(l => l.product_id)) && r.status >= 400 && r.status < 600 && r.status !== 401 && r.status !== 429) {
      pricingRefused = shopvoxError(r) || String(r.status);
      so.line_items = so.line_items.map(svPlainLine);
      r = await svCall(env, "POST", "/sales_orders", { sales_order: so });
    }
    if (!r.ok) return fail(r);
    let o = r.data.salesOrder || r.data;
    // Read it back to see what shopVOX kept (sizes, dropdowns, product, fields, price)
    let check = null;
    // What shopVOX made of each item (from its own answer, no extra call): linked to the product or a custom one
    if (!b.send_pricing && Array.isArray(o.lineItems)) {
      check = svPricingCheck(items, o, pricingRefused);
      await kvPut(env, "sv_send_check", { at: Date.now(), so: o.txnNumber || "", check, sent: so.line_items.slice(0, 3).map(l => ({ name: l.name, product_id: l.product_id || "", product_name: l.product_name || "" })),
        got: (o.lineItems || []).slice(0, 3).map(l => ({ name: l.name, productId: l.productId, productType: l.productType, productName: l.productName })) }, 0);
    }
    if (b.send_pricing) {
      const back = o.id ? await svCall(env, "GET", `/sales_orders/${o.id}`) : null;
      const full = back && back.ok ? back.data.salesOrder || back.data : o;
      check = svPricingCheck(items, full, pricingRefused);
      await kvPut(env, "sv_send_check", { at: Date.now(), so: full.txnNumber || "", check, sent: so.line_items.slice(0, 3), got: (full.lineItems || []).slice(0, 3) }, 0);
    }
    // Made from a draft saved in the app: that card becomes this sales order
    if (Number(b.job_id) > 0 && o.id)
      await env.DB.prepare(`UPDATE board_jobs SET sv_id = ?, so = ?, draft = '', stage = CASE WHEN stage = 'quote' THEN 'new' ELSE stage END, stage_at = ? WHERE id = ? AND sv_id = '' AND NOT EXISTS (SELECT 1 FROM board_jobs WHERE sv_id = ?)`).bind(o.id, String(o.txnNumber || ""), todayNY(), Number(b.job_id), o.id).run();
    const job = await svToBoard(env, o, user, `Made sales order ${o.txnNumber || ""} in shopVOX`.trim());
    // The board's own details from the form
    const extra = {};
    for (const k of ["phone", "email", "notes"]) if (b[k]) extra[k] = cleanText(b[k], k === "notes" ? 4000 : 160);
    if (Array.isArray(b.materials)) extra.materials = JSON.stringify(b.materials.slice(0, 40).map(x => ({ name: cleanText(x.name, 120), status: MATERIAL_STATES.includes(x.status) ? x.status : "need", ...(supKey(x.supplier) ? { supplier: supKey(x.supplier) } : {}) })).filter(x => x.name));
    for (const k of ["stage", "proof", "engraving"]) if (b[k]) extra[k] = String(b[k]);
    if (/^\d{4}-\d{2}-\d{2}$/.test(b.finish_on || "")) extra.finish_on = b.finish_on;
    if (Array.isArray(b.parts) && can(user, "money")) extra.parts = JSON.stringify(cleanParts(b.parts));
    if (b.request_id) extra.request_id = Number(b.request_id) || null;
    if (Object.keys(extra).length) await env.DB.prepare(`UPDATE board_jobs SET ${Object.keys(extra).map(k => k + " = ?").join(", ")} WHERE id = ?`).bind(...Object.values(extra), job.id).run();
    if (extra.request_id) {
      await env.DB.prepare(`UPDATE requests SET job_id = ? WHERE id = ?`).bind(job.id, extra.request_id).run();
      if (o.id) await webPhotosToSv(env, extra.request_id, o.id);
    }
    return json({ ok: true, check, job: jobFor(user, boardRow(await env.DB.prepare(`SELECT * FROM board_jobs WHERE id = ?`).bind(job.id).first())) });
  }

  const sm = path.match(/^\/api\/orders\/sv\/sales_orders\/([0-9a-f-]{36})(?:\/(notes|files|invoice))?$/i);
  if (sm) {
    const id = sm[1], part = sm[2] || "";
    // One order in full: details and items, notes, files, jobs (4 calls, kept 10 minutes)
    if (!part && m === "GET") {
      const hooks = await svHooksOn(env);
      const v = await svCached(env, "so:" + id, 4 * 3600, fresh, async () => {
        const [o, n, a, jb] = await Promise.all([
          shopvoxCall(env, "GET", `/sales_orders/${id}`),
          shopvoxCall(env, "GET", `/notes?work_order_id=${id}&per_page=50`),
          shopvoxCall(env, "GET", `/sales_orders/${id}/assets?all_categories=true&per_page=50`),
          shopvoxCall(env, "GET", `/sales_orders/${id}/jobs`),
        ]);
        await svCount(env, 4);
        if (!o.ok) return { error: shopvoxError(o) };
        await svLearn(env, [o.data.salesOrder || o.data]);
        // Remember which order each job belongs to, so a job webhook can clear the right order
        if (jb.ok) await Promise.all(svList(jb.data).filter(x => x.id).map(x => kvPut(env, "svjob:" + x.id, id, 120 * 86400)));
        return {
          order: svOrderView(o.data.salesOrder || o.data),
          notes: n.ok ? svList(n.data).map(x => ({ id: x.id, text: x.content, by: (x.createdBy && x.createdBy.name) || "", at: x.createdAt })).reverse() : [],
          jobs: jb.ok ? svList(jb.data).map(svJobView) : [],
          files: a.ok ? svList(a.data).map(x => ({ id: x.id, name: x.name || x.fileName, url: x.fileUrl, type: x.fileMimetype || "", at: x.createdAt })) : [],
          at: Date.now(),
        };
      });
      if (v.error) return json(v, 502);
      const clean = svCleanView(v);
      return json(can(user, "money") ? clean : { ...clean, order: svNoMoney(clean.order) });
    }
    // Change the order's header (items can only be changed in shopVOX itself)
    if (!part && m === "PUT") {
      const b = await readJson(request), so = {};
      if (b.what !== undefined) so.title = cleanText(b.what, 200);
      if (b.description !== undefined) so.description = svLong(b.description, 4000);
      if (b.due !== undefined) so.due_date = svDateIn(b.due) || null;
      if (b.po !== undefined) so.customer_po_number = cleanText(b.po, 60);
      // Shipping added later: shopVOX keeps it as the order's shipping charge (items can't be changed from outside shopVOX)
      if (b.shipping !== undefined) { if (!can(user, "money")) return notAllowed(); so.shipping_charges_in_dollars = svMoney(b.shipping); }
      if (!Object.keys(so).length) return json({ error: "Nothing to change." }, 400);
      const r = await svCall(env, "PUT", `/sales_orders/${id}`, { sales_order: so });
      if (!r.ok) return fail(r);
      await svForget(env, "so:" + id);
      let o = r.data.salesOrder || r.data, shippingKept;
      if (b.shipping !== undefined) {
        // Read it back: shopVOX may quietly ignore a field it doesn't take from other apps
        const back = await svCall(env, "GET", `/sales_orders/${id}`);
        if (back.ok) o = back.data.salesOrder || back.data;
        shippingKept = Math.abs(Number(o.shippingChargesInDollars || 0) - Number(svMoney(b.shipping) || 0)) < 0.005;
      }
      const job = await svToBoard(env, o, user, b.shipping !== undefined ? (shippingKept ? `Set shipping to $${Number(b.shipping).toFixed(2)} in shopVOX` : "Tried to set shipping in shopVOX (it didn't keep it)") : "Changed the order in shopVOX");
      return json({ ok: true, job: jobFor(user, job), ...(shippingKept !== undefined ? { shippingKept } : {}) });
    }
    if (part === "notes" && m === "POST") {
      const text = svLong((await readJson(request)).text, 8000);
      if (!text) return json({ error: "Type the note first." }, 400);
      const r = await svCall(env, "POST", `/notes?work_order_id=${id}`, { note: { content: text } });
      if (!r.ok) return fail(r);
      await svForget(env, "so:" + id);
      const job = await env.DB.prepare(`SELECT id FROM board_jobs WHERE sv_id = ?`).bind(id).first();
      if (job) await logActivity(env, job.id, user, "Added a note in shopVOX");
      return json({ ok: true });
    }
    if (part === "files" && m === "POST") {
      const form = await request.formData().catch(() => null);
      const file = form && form.get("file");
      if (!file || typeof file === "string") return json({ error: "Pick a file first." }, 400);
      if (/\.(svg|html?)$/i.test(file.name)) return json({ error: "shopVOX doesn't take SVG or HTML files." }, 400);
      const out = new FormData();
      out.append("file", file, file.name);
      if (form.get("internal") === "1") out.append("internal_use", "true");
      const r = await svCall(env, "POST", `/sales_orders/${id}/assets`, out);
      if (!r.ok) return fail(r);
      await svForget(env, "so:" + id);
      const job = await env.DB.prepare(`SELECT id FROM board_jobs WHERE sv_id = ?`).bind(id).first();
      if (job) await logActivity(env, job.id, user, `Added the file ${cleanText(file.name, 120)} in shopVOX`);
      return json({ ok: true });
    }
    // Make the invoice (it gets every item not invoiced yet). Emailing it is done in shopVOX.
    if (part === "invoice" && m === "POST") {
      const r = await svCall(env, "POST", `/sales_orders/${id}/to_invoice`);
      if (!r.ok) return fail(r);
      const inv = r.data.invoice || r.data;
      await svForget(env, "so:" + id, "invoices");
      const job = await env.DB.prepare(`SELECT id FROM board_jobs WHERE sv_id = ?`).bind(id).first();
      if (job) await logActivity(env, job.id, user, `Made invoice ${inv.txnNumber || ""} in shopVOX`.trim());
      return json({ ok: true, invoice: { id: inv.id, number: inv.txnNumber || "", total: inv.totalPriceWithTaxInDollars ?? null } });
    }
  }

  // A proof for a job (shopVOX keeps it; sending it to the customer is done in shopVOX)
  const pm = path.match(/^\/api\/orders\/sv\/jobs\/([0-9a-f-]{36})\/proofs$/i);
  if (pm && m === "POST") {
    const form = await request.formData().catch(() => null);
    const file = form && form.get("file");
    if (!file || typeof file === "string") return json({ error: "Pick a file first." }, 400);
    const out = new FormData();
    out.append("file", file, file.name);
    const r = await svCall(env, "POST", `/jobs/${pm[1]}/proofs`, out);
    if (!r.ok) return fail(r);
    const so = svId(form.get("so"));
    if (so) {
      await svForget(env, "so:" + so);
      const job = await env.DB.prepare(`SELECT id FROM board_jobs WHERE sv_id = ?`).bind(so).first();
      if (job) await logActivity(env, job.id, user, `Uploaded a proof (${cleanText(file.name, 100)}) in shopVOX`);
    }
    return json({ ok: true });
  }

  // Quotes and invoices lists: the newest 50, kept 5 minutes
  const lm = path.match(/^\/api\/orders\/sv\/(quotes|invoices)$/);
  if (lm && m === "GET") {
    const kind = lm[1];
    const v = await svCached(env, kind, (await svHooksOn(env)) ? 86400 : 1800, fresh, async () => {
      const r = await svCall(env, "GET", `/${kind}?per_page=50`);
      return r.ok ? { list: svList(r.data).map(o => svListView(o, kind)), at: Date.now() } : { error: shopvoxError(r) };
    });
    return v.error ? json(v, 502) : json(v);
  }
  // A quote the customer said yes to: make it a sales order (and put it on the board) or an invoice
  const qm = path.match(/^\/api\/orders\/sv\/quotes\/([0-9a-f-]{36})\/(sales_order|invoice)$/i);
  if (qm && m === "POST") {
    const r = await svCall(env, "POST", `/quotes/${qm[1]}/to_${qm[2]}`);
    if (!r.ok) return fail(r);
    await svForget(env, "quotes", "invoices");
    if (qm[2] === "invoice") { const inv = r.data.invoice || r.data; return json({ ok: true, invoice: { id: inv.id, number: inv.txnNumber || "" } }); }
    const o = r.data.salesOrder || r.data;
    const job = await svToBoard(env, o, user, `Made sales order ${o.txnNumber || ""} from a quote`.trim());
    return json({ ok: true, job: jobFor(user, job) });
  }
  return json({ error: "Not found" }, 404);
}

// ---------------------------------------------------------------- Outlook email (Microsoft Graph)
// The shop's mailbox (WhimsicalPig@hotmail.com, or any Outlook / Microsoft 365 mailbox) is
// connected once by an owner: Settings & Help → Email → Connect Outlook. That needs a free
// Microsoft app registration: MS_CLIENT_ID (var) and MS_CLIENT_SECRET (Secret); see the README.
// Email never goes through shopVOX, so it costs no shopVOX calls.
const msReady = env => !!(env.MS_CLIENT_ID && env.MS_CLIENT_SECRET);
const MS_SCOPES = "offline_access User.Read Mail.ReadWrite Mail.Send";
const msAuthBase = env => env.MS_AUTH_BASE || `https://login.microsoftonline.com/${env.MS_TENANT || "common"}/oauth2/v2.0`;
const msGraph = env => env.MS_GRAPH_BASE || "https://graph.microsoft.com/v1.0";
const msRedirect = url => url.origin + "/api/orders/mail/callback";

async function msTokenCall(env, params) {
  const r = await fetch(msAuthBase(env) + "/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.MS_CLIENT_ID, client_secret: env.MS_CLIENT_SECRET, scope: MS_SCOPES, ...params }),
  });
  const d = await r.json().catch(() => ({}));
  if (r.ok && d.access_token) return d;
  const why = `${d.error || ""} ${d.error_description || ""}`;
  // Sign in again: the sign-in ran out, was revoked, or the password changed. Secret: the app's secret ran out or is wrong.
  const needs = /AADSTS7000222|AADSTS7000215|invalid_client/i.test(why) ? "secret" : /invalid_grant|interaction_required|AADSTS700082|AADSTS50173|AADSTS70008/i.test(why) ? "reconnect" : "";
  return { error: d.error_description || d.error || `Microsoft said ${r.status}`, needs };
}
// A working access token, renewed when it's about to run out
async function msToken(env, renew) {
  const st = ((await kvGet(env, "ms_mail")) || {}).value;
  if (!st || !st.refresh) return { error: "Email isn't connected." };
  if (!renew && st.access && st.exp > Date.now() + 60e3) return { token: st.access };
  const t = await msTokenCall(env, { grant_type: "refresh_token", refresh_token: st.refresh });
  if (t.error) {
    // A passing hiccup (Microsoft busy, no network) keeps the sign-in: the next try usually works
    await kvPut(env, "ms_mail", { ...st, access: t.needs ? "" : st.access, error: t.error, needs: t.needs || "", errAt: Date.now() }, 0);
    if (!t.needs && st.access && st.exp > Date.now()) return { token: st.access };
    return { error: t.needs === "secret" ? "Email stopped: the Microsoft app secret ran out. An owner can paste a new one in Settings → Fix a problem → Keys & logins."
      : t.needs === "reconnect" ? "Outlook needs to be signed in again. An owner can press Connect Outlook in Settings." : "Couldn't reach Microsoft just now. Try again in a minute." };
  }
  await kvPut(env, "ms_mail", { ...st, access: t.access_token, refresh: t.refresh_token || st.refresh, exp: Date.now() + (t.expires_in || 3600) * 1000, error: "", needs: "", refAt: Date.now() }, 0);
  return { token: t.access_token };
}
async function msCall(env, method, path, body, headers = {}) {
  const t = await msToken(env);
  if (t.error) return { ok: false, status: 401, error: t.error, data: {} };
  const r = await fetch(path.startsWith("http") ? path : msGraph(env) + path, {
    method, headers: { Authorization: "Bearer " + t.token, ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (headers.raw) return r;
  const text = await r.text();
  let data = {}; try { data = text ? JSON.parse(text) : {}; } catch { data = {}; }
  return { ok: r.ok, status: r.status, data, error: r.ok ? "" : (data.error && data.error.message) || `Microsoft said ${r.status}` };
}
const msAddr = a => a && a.emailAddress ? { name: a.emailAddress.name || "", email: (a.emailAddress.address || "").toLowerCase() } : { name: "", email: "" };
const msLite = m => ({
  id: m.id, subject: m.subject || "(no subject)", from: msAddr(m.from), to: (m.toRecipients || []).map(msAddr),
  at: m.receivedDateTime || m.sentDateTime || "", read: m.isRead !== false, files: !!m.hasAttachments, preview: (m.bodyPreview || "").slice(0, 200),
  sent: false,
});
const MS_SELECT = "id,subject,from,toRecipients,receivedDateTime,sentDateTime,isRead,hasAttachments,bodyPreview,conversationId";
const msId = v => /^[A-Za-z0-9=+\/_\-]{1,400}$/.test(String(v || "")) ? String(v) : "";

// Which order an email belongs to. Surest first: the sender's address is on the order; the email names an SO number or a
// website order number (then the sender's address is added to that order, so their next emails connect by themselves);
// else someone at the same company (same email domain) is on an order: offered as a guess.
const MAIL_FREE = /^(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|aol|icloud|me|mac|comcast|verizon|att|sbcglobal|protonmail|proton|gmx|mail|rr|twcny\.rr|nycap\.rr|frontiernet|charter|spectrum|windstream|optonline|cox|earthlink)\.(com|net|me|org)$|\.mil$|\.gov$|\.edu$/i;
const MAIL_ROBOT = /(^|[._-])(no-?reply|do-?not-?reply|notifications?|mailer|bounce|postmaster|alerts?)([._-]|@)|@(.*\.)?(shopvox\.com|thewhimsicalpig\.com|square(up)?\.com|paypal\.com)$/i;
async function mailMatch(env, list) {
  // Open orders first, then the newest: an email goes with the work that's going on now
  const { results } = await env.DB.prepare(`SELECT id, email, customer, so, stage, request_id FROM board_jobs WHERE id IN (${liveIds(90)})
      ORDER BY CASE WHEN stage = 'done' THEN 1 ELSE 0 END, id DESC`).all();
  const refs = (await env.DB.prepare(`SELECT ref, job_id FROM requests WHERE job_id IS NOT NULL AND created_at > datetime('now', '-365 days')`).all()).results;
  const own = ((((await kvGet(env, "ms_mail")) || {}).value || {}).account || "").toLowerCase();
  const card = (j, how) => ({ id: j.id, customer: j.customer, so: j.so, done: j.stage === "done", how });
  const byEmail = {}, byDomain = {}, bySo = {}, byId = {};
  for (const j of results) {
    byId[j.id] = j;
    if (j.so) bySo[String(j.so)] = j;
    for (const e of String(j.email || "").toLowerCase().split(/[,;\s]+/).filter(x => x.includes("@"))) {
      (byEmail[e] = byEmail[e] || []).push(j);
      const d = e.split("@")[1]; if (d && !MAIL_FREE.test(d) && j.stage !== "done") (byDomain[d] = byDomain[d] || new Set()).add(j);
    }
  }
  const byRef = {}; for (const r of refs) if (byId[r.job_id]) byRef[String(r.ref).toUpperCase()] = byId[r.job_id];
  const add = [];
  const out = list.map(x => {
    const from = x.from.email, text = `${x.subject} ${x.preview}`;
    if (byEmail[from]) { const open = byEmail[from].filter(j => j.stage !== "done"); return { ...x, orders: (open.length ? open.slice(0, 3) : byEmail[from].slice(0, 1)).map(j => card(j, "email")), maybe: [] }; }
    const hits = new Map();
    for (const mm of text.matchAll(/(?:\bS\.?\s?O\.?\s*#?|\bsales\s+order\s*#?|\border\s*#|#)\s*(\d{3,6})\b/gi)) { const j = bySo[mm[1]]; if (j) hits.set(j.id, card(j, "so")); }
    for (const mm of text.matchAll(/\bWP-[A-Z0-9-]{4,20}\b/gi)) { const j = byRef[mm[0].toUpperCase()]; if (j) hits.set(j.id, card(j, "ref")); }
    if (hits.size) {
      if (hits.size === 1 && from && from !== own && !MAIL_ROBOT.test(from)) add.push([[...hits.keys()][0], from]);
      return { ...x, orders: [...hits.values()], maybe: [] };
    }
    const d = from.split("@")[1] || "";
    return { ...x, orders: [], maybe: d && byDomain[d] ? [...byDomain[d]].slice(0, 3).map(j => card(j, "domain")) : [] };
  });
  // Remember the sender on that order (once), so the order shows all their emails from now on
  for (const [id, e] of add) {
    const j = byId[id], have = String(j.email || "").toLowerCase().split(/[,;\s]+/).filter(Boolean);
    if (have.includes(e) || have.length >= 6) continue;
    have.push(e); j.email = have.join(", ");
    await env.DB.prepare(`UPDATE board_jobs SET email = ? WHERE id = ?`).bind(j.email, id).run();
  }
  return out;
}

const MAIL_TEMPLATES = [
  { name: "Got it", text: "Hi {first},\n\nThanks for reaching out! We got your message and we're on it. We'll be in touch soon.\n\nThank you!\n{shop}" },
  { name: "Ready for pickup", text: "Hi {first},\n\nGood news: your order{so} is ready for pickup at {shop}. Stop by any time we're open.\n\nThank you!\n{shop}" },
  { name: "Here's the price", text: "Hi {first},\n\nThanks for asking! For {what}, the price would be $____.\n\nIf that works for you, just reply and we'll get started.\n\nThank you!\n{shop}" },
  { name: "Need a bit more info", text: "Hi {first},\n\nThanks for your order! Before we start, could you send us:\n\n- \n\nThank you!\n{shop}" },
  { name: "Proof is ready", text: "Hi {first},\n\nYour proof{so} is ready. Please take a look and let us know if it's good to go or what you'd like changed.\n\nThank you!\n{shop}" },
  { name: "Thank you", text: "Hi {first},\n\nThank you so much for your order! We hope you love it.\n\n{shop}" },
];
async function mailTemplates(env) {
  const v = ((await kvGet(env, "mail_templates")) || {}).value;
  return Array.isArray(v) && v.length ? v : MAIL_TEMPLATES;
}

// Where an order is, from the shop's email: a proof sent to the customer (with a file), the customer saying it's
// approved, or the shop telling them it's ready for pickup. Two calls to Outlook (sent and inbox, newest 100 each).
const SIG_PROOF = /\bproofs?\b/i, SIG_READY = /\bready (for|to be) pick(ed)?[\s-]?up\b|\bis ready\b|\bare ready\b/i;
const SIG_OK = /\b(approved?|approve it|looks (good|great|perfect|amazing)|love (it|them)|perfect|go ahead|good to go|all good)\b/i;
const SIG_NOT = /\b(not|n't|don'?t|no)\b[^.!?]{0,20}\b(approve|good|love|perfect)|\bchange|\bfix\b|\binstead\b/i;
async function mailSignals(env) {
  const [sent, inbox] = await Promise.all([
    msCall(env, "GET", `/me/mailFolders/sentitems/messages?$top=100&$orderby=sentDateTime desc&$select=${MS_SELECT}`),
    msCall(env, "GET", `/me/mailFolders/inbox/messages?$top=100&$orderby=receivedDateTime desc&$select=${MS_SELECT}`)]);
  if (!sent.ok && !inbox.ok) return { error: sent.error || inbox.error };
  const { results } = await env.DB.prepare(`SELECT id, email, so, stage, proof FROM board_jobs WHERE id IN (SELECT id FROM board_jobs WHERE stage < 'done' UNION ALL SELECT id FROM board_jobs WHERE stage > 'done') AND stage != 'quote' AND sv_id != ''`).all();
  const byEmail = {}, bySo = {};
  for (const j of results) {
    if (j.so) bySo[String(j.so)] = j;
    for (const e of String(j.email || "").toLowerCase().split(/[,;\s]+/).filter(x => x.includes("@"))) (byEmail[e] = byEmail[e] || []).push(j);
  }
  const jobsFor = (addrs, text) => {
    const hit = new Map();
    for (const mm of text.matchAll(/(?:\bS\.?\s?O\.?\s*#?|\border\s*#?|#)\s*(\d{3,6})\b/gi)) if (bySo[mm[1]]) hit.set(bySo[mm[1]].id, bySo[mm[1]]);
    if (!hit.size) for (const a of addrs) for (const j of byEmail[a] || []) hit.set(j.id, j);
    return hit.size > 3 ? [] : [...hit.values()];   // one person on many orders: too unsure to say
  };
  const RANK = { proof: 1, approved: 2, ready: 4 }, out = {};
  const note = (j, stage, why, at, subject) => {
    const o = out[j.id];
    if (!o || RANK[stage] > RANK[o.stage] || (RANK[stage] === RANK[o.stage] && at > o.at)) out[j.id] = { stage, why, at, subject: String(subject || "").slice(0, 120) };
  };
  const proofAt = {};
  for (const m of sent.ok ? sent.data.value || [] : []) {
    const x = msLite(m), at = m.sentDateTime || x.at, text = `${x.subject} ${x.preview}`;
    for (const j of jobsFor(x.to.map(t => t.email), text)) {
      if (SIG_READY.test(text)) note(j, "ready", "You emailed them that it's ready", at, x.subject);
      else if (SIG_PROOF.test(text) && (x.files || /attach/i.test(text))) { note(j, "proof", "You emailed them a proof", at, x.subject); proofAt[j.id] = proofAt[j.id] && proofAt[j.id] > at ? proofAt[j.id] : at; }
    }
  }
  for (const m of inbox.ok ? inbox.data.value || [] : []) {
    const x = msLite(m), text = `${x.subject} ${x.preview}`;
    // shopVOX's own email when a customer approves a proof in its portal
    if (/shopvox/i.test(x.from.email) && /\bproof/i.test(text) && /approv/i.test(text) && !/disapprov|not approved|reject/i.test(text)) {
      for (const j of jobsFor([], text)) note(j, "approved", "shopVOX says the customer approved the proof", x.at, x.subject);
      continue;
    }
    if (MAIL_ROBOT.test(x.from.email) || !SIG_OK.test(text) || SIG_NOT.test(text)) continue;
    for (const j of jobsFor([x.from.email], text))
      if ((proofAt[j.id] && x.at > proofAt[j.id]) || j.proof === "sent" || j.stage === "proof") note(j, "approved", "They emailed back that it's approved", x.at, x.subject);
  }
  return { signals: out, at: Date.now() };
}

// ---------------------------------------------------------------- proofs waiting on the customer
// Orders whose proof went out: ask shopVOX if the newest proof is approved or the customer wants changes.
// At most 15 orders, kept 30 minutes, so it stays a handful of shopVOX calls.
async function proofWatch(env, fresh) {
  const have = ((await kvGet(env, "proof_watch")) || {}).value;
  if (have && !fresh && Date.now() - have.at < 30 * 60e3) return have;
  if (!shopvoxReady(env)) return { proofs: {}, at: Date.now() };
  const { results } = await env.DB.prepare(`SELECT id, sv_id, so FROM board_jobs WHERE id IN (SELECT id FROM board_jobs WHERE stage IN ('new', 'proof')) AND sv_id != '' AND (proof = 'sent' OR stage = 'proof')
      ORDER BY updated_at DESC LIMIT 15`).all();
  const out = {}; let calls = 0, slow = false;
  for (const j of results) {
    if (slow) break;
    let ids = ((await kvGet(env, "svjobs:" + j.sv_id)) || {}).value;
    if (!ids) {
      const r = await shopvoxCall(env, "GET", `/sales_orders/${j.sv_id}/jobs`); calls++;
      if (r.status === 429) { slow = true; break; }
      if (!r.ok) continue;
      const list = svList(r.data);
      ids = list.filter(x => x.id && x.requireProofing !== false).map(x => x.id).slice(0, 3);
      await kvPut(env, "svjobs:" + j.sv_id, ids, 86400);
    }
    const states = [];
    for (const id of ids) {
      const r = await shopvoxCall(env, "GET", `/jobs/${id}/proofs?per_page=1`); calls++;
      if (r.status === 429) { slow = true; break; }
      const p = r.ok ? svList(r.data)[0] : null;
      if (p) states.push({ state: String(p.workflowState || "").toLowerCase(), at: p.approvedAt || p.updatedAt || p.createdAt || "" });
    }
    if (!states.length) continue;
    const ask = states.find(x => /disapprov|reject/.test(x.state));
    if (ask) out[j.id] = { state: "changes", at: ask.at, so: j.so };
    else if (states.every(x => x.state === "approved")) out[j.id] = { state: "approved", at: states.map(x => x.at).sort().pop(), so: j.so };
  }
  if (calls) await svCount(env, calls);
  const v = { proofs: out, at: Date.now() };
  if (!slow) await kvPut(env, "proof_watch", v, 0);
  return v;
}

// ---------------------------------------------------------------- quotes customers answer online
async function appEvent(env, e) {
  const list = ((await kvGet(env, "app_events")) || {}).value || [];
  list.unshift({ id: b64u(crypto.getRandomValues(new Uint8Array(6))), at: new Date().toISOString(), ...e });
  await kvPut(env, "app_events", list.slice(0, 40), 0);
}
async function quoteLink(request, env, url, id, user) {
  const b = await readJson(request);
  const row = await env.DB.prepare(`SELECT * FROM board_jobs WHERE id = ? AND stage = 'quote'`).bind(id).first();
  if (!row) return json({ error: "That quote isn't here any more." }, 404);
  let d = {}; try { d = JSON.parse(row.draft || "{}"); } catch {}
  if (!d.link) d.link = b64u(crypto.getRandomValues(new Uint8Array(18)));
  // What the sales order will be when the customer approves (made by the app from the quote's items)
  if (b.so_body && typeof b.so_body === "object") d.soBody = b.so_body;
  const text = JSON.stringify(d);
  if (text.length > 200000) return json({ error: "This quote is too big to send a link for." }, 400);
  await kvPut(env, "qlink:" + d.link, { id }, 0);
  const job = await env.DB.prepare(`UPDATE board_jobs SET draft = ?, updated_at = datetime('now') WHERE id = ? RETURNING *`).bind(text, id).first();
  return json({ ok: true, url: `${url.origin}/q/${d.link}`, job: jobFor(user, boardRow(job)) });
}
const qMoney = n => "$" + (Math.round((+n || 0) * 100) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const qNice = d => d ? new Date(d.slice(0, 10) + "T12:00").toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }) : "";
async function quotePage(request, env, url, path) {
  const B = await bizGet(env);
  const token = path.slice(3).replace(/\/+$/, "");
  const shut = (t, msg) => pageHtml(t, `<h1>${htmlEsc(t)}</h1><p>${msg}</p>${bizFoot(B)}`, 404);
  if (!/^[A-Za-z0-9_-]{20,40}$/.test(token)) return shut("Quote not found", "This link doesn't look right. Please reply to our email and we'll send it again.");
  const link = ((await kvGet(env, "qlink:" + token)) || {}).value;
  if (!link) return shut("Quote not found", "This quote link isn't active any more. Please reply to our email and we'll help.");
  const row = await env.DB.prepare(`SELECT * FROM board_jobs WHERE id = ?`).bind(link.id).first();
  if (!row) return shut("Quote not found", "This quote isn't available any more. Please reply to our email and we'll help.");
  // Already an order
  if (row.stage !== "quote") {
    return pageHtml("Your order", `<h1>Thank you!</h1><p class="ok">This quote was approved${link.so || row.so ? ` and is now order <b>#${htmlEsc(link.so || row.so)}</b>` : ""}.</p>
      <p>We'll be in touch about the next steps. Questions? Just reply to our email.</p>${bizFoot(B)}`);
  }
  let d = {}; try { d = JSON.parse(row.draft || "{}"); } catch {}
  if (d.link !== token) return shut("Quote not found", "This quote link isn't active any more. Please reply to our email and we'll help.");
  const items = (d.items || []).filter(it => String(it.name || "").trim());
  const total = items.reduce((a, it) => a + (+it.qty || 0) * (+it.price || 0), 0);
  const sentOn = d.sentOn || d.quotedOn || todayNY();
  const until = new Date(new Date(sentOn + "T12:00").getTime() + 30 * 86400e3).toISOString().slice(0, 10);
  const expired = todayNY() > until;
  const first = String(row.customer || "").split(/\s+/)[0];

  if (request.method === "POST") {
    const f = await request.formData().catch(() => null);
    const action = f && String(f.get("action") || ""), note = cleanText(f && f.get("note"), 2000), who = cleanText(f && f.get("name"), 80);
    const answers = Array.isArray(d.replies) ? d.replies : [];
    if (answers.length >= 12) return pageHtml("Thanks", `<h1>Thanks!</h1><p>We've got your messages. We'll get back to you soon.</p>`);
    const save = async (patch, from) => {
      const next = JSON.stringify({ ...d, ...patch, replies: [...answers, { action, note, who, at: new Date().toISOString() }].slice(-12) });
      // Only if nobody answered in between (a double click or two people at once)
      const r = await env.DB.prepare(`UPDATE board_jobs SET draft = ?, updated_at = datetime('now') WHERE id = ? AND draft = ? AND stage = 'quote'`).bind(next, row.id, from).run();
      return r.meta && r.meta.changes > 0;
    };
    if (action === "changes" || action === "decline") {
      if (action === "changes" && !note) return pageHtml("Your quote", `<h1>What would you like changed?</h1><p>Please go back and type what you'd like different, so we can update your quote.</p>`, 400);
      if (!(await save({ qstate: action === "changes" ? "changes" : "declined" }, row.draft))) return pageHtml("Thanks", `<h1>Thanks!</h1><p>We've got your answer.</p>`);
      await logActivity(env, row.id, { name: row.customer || "The customer" }, action === "changes" ? `Asked for changes to the quote: ${note}` : `Said no thanks to the quote${note ? `: ${note}` : ""}`);
      await appEvent(env, { kind: action, job_id: row.id, customer: row.customer, note });
      return pageHtml("Thanks", action === "changes"
        ? `<h1>Thanks${first ? ", " + htmlEsc(first) : ""}!</h1><p>We'll update your quote and send it back to you soon.</p>${bizFoot(B)}`
        : `<h1>Thanks for letting us know</h1><p>If you change your mind or need something else, just reply to our email.</p>${bizFoot(B)}`);
    }
    if (action === "approve") {
      if (expired) return pageHtml("Quote expired", `<h1>This quote has expired</h1><p>Prices may have changed. Please use <b>Ask for changes</b> and we'll send you an updated quote.</p>`, 400);
      if (!(await save({ qstate: "accepted", acceptedAt: new Date().toISOString() }, row.draft))) return pageHtml("Thanks", `<h1>Thank you!</h1><p>We've got your approval. We'll be in touch.</p>`);
      const fresh = await env.DB.prepare(`SELECT draft FROM board_jobs WHERE id = ?`).bind(row.id).first();
      let so = "", err = "";
      if (d.soBody && shopvoxReady(env)) {
        // Make the sales order exactly as the app would when someone presses "Make it a sales order"
        const body = { ...d.soBody, job_id: row.id, po: d.po || d.soBody.po || "" };
        const req = new Request(url.origin + "/api/orders/sv/sales_orders", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        const sys = { id: 0, name: `${row.customer || "The customer"} (approved the quote online)`, email: "", role: "owner" };
        try {
          const res = await svRoute(req, env, new URL(req.url), "/api/orders/sv/sales_orders", "POST", sys);
          const out = await res.json().catch(() => ({}));
          if (res.ok && out.job && out.job.so) so = String(out.job.so); else err = out.error || `shopVOX said no (${res.status})`;
        } catch (e) { err = String(e && e.message || e); }
      } else err = d.soBody ? "shopVOX isn't connected" : "This quote was sent before online approval could make orders";
      if (so) await kvPut(env, "qlink:" + token, { id: row.id, so }, 0);
      else if (fresh) {
        // Couldn't make it: keep it a quote marked approved, so the shop makes the order from the app
        let dd = {}; try { dd = JSON.parse(fresh.draft || "{}"); } catch {}
        await env.DB.prepare(`UPDATE board_jobs SET draft = ? WHERE id = ? AND stage = 'quote'`).bind(JSON.stringify({ ...dd, soError: err }), row.id).run();
      }
      await logActivity(env, row.id, { name: row.customer || "The customer" }, so ? `Approved the quote online. Sales order ${so} was made in shopVOX.` : `Approved the quote online. The sales order still needs making (${err}).`);
      await appEvent(env, { kind: "approved", job_id: row.id, customer: row.customer, so, err, note });
      return pageHtml("Thank you", `<h1>Thank you${first ? ", " + htmlEsc(first) : ""}!</h1>
        ${so ? `<p class="ok">Your quote is approved. Your order number is <b>#${htmlEsc(so)}</b>.</p>` : `<p class="ok">Your quote is approved.</p><p>We'll email you your order number shortly.</p>`}
        <p>We'll be in touch about the next steps. Questions? Just reply to our email.</p>${bizFoot(B)}`);
    }
    return pageHtml("Your quote", `<h1>Something went wrong</h1><p>Please go back and try again.</p>`, 400);
  }

  const state = d.qstate || "draft";
  const rows = items.map(it => `<tr><td>${htmlEsc(it.name)}${it.description ? `<br><span class="hint">${htmlEsc(String(it.description).slice(0, 400))}</span>` : ""}</td>
    <td class="n">${htmlEsc(it.qty || 1)}</td><td class="n">${qMoney((+it.qty || 0) * (+it.price || 0))}</td></tr>`).join("");
  const said = state === "changes" ? `<p class="hint">You asked for changes. We're working on an updated quote. You can still approve this one or send more notes.</p>`
    : state === "declined" ? `<p class="hint">You said no thanks to this quote. Changed your mind? You can still approve it or ask for changes.</p>` : "";
  return pageHtml("Your quote", `<style>table{width:100%;border-collapse:collapse;margin:14px 0}td,th{padding:9px 0;border-bottom:1px solid rgba(246,238,240,.12);text-align:left;vertical-align:top}
    th{color:#bba7ae;font-weight:400;font-size:.85rem}.n{text-align:right;white-space:nowrap;padding-left:12px}.tot td{border:0;font-weight:700;font-size:1.1rem}
    form{margin:0}textarea,input{width:100%;box-sizing:border-box;margin:6px 0 10px;padding:12px;border-radius:12px;border:1px solid rgba(231,163,184,.35);background:#141112;color:#f6eef0;font:15px Lato,Arial,sans-serif}
    details{margin-top:12px;border:1px solid rgba(246,238,240,.12);border-radius:14px;padding:12px 16px}summary{cursor:pointer;font-weight:700;color:#e7a3b8}
    .btn.w{width:100%}.btn.ghost{background:transparent;border:1px solid rgba(231,163,184,.5);color:#e7a3b8}</style>
    <p class="hint" style="margin:0">${htmlEsc(B.name)} · Quote</p>
    <h1>${first ? `Hi ${htmlEsc(first)}, here's` : "Here's"} your quote</h1>
    <p class="hint">${row.what && row.what !== "Quote" ? htmlEsc(row.what) + " · " : ""}Quoted ${qNice(sentOn)} · ${expired ? `<span class="bad">expired ${qNice(until)}</span>` : `good until ${qNice(until)}`}</p>
    <table><tr><th>Item</th><th class="n">Qty</th><th class="n">Price</th></tr>${rows}<tr class="tot"><td>Total</td><td></td><td class="n">${qMoney(total)}</td></tr></table>
    <p class="hint" style="margin-top:-6px">Plus sales tax.</p>${said}
    ${expired ? `<p class="bad">This quote has expired. Ask for changes and we'll send you an updated one.</p>` : `<form method="post"><input type="hidden" name="action" value="approve">
      <button class="btn w" type="submit">Approve this quote</button><p class="hint" style="text-align:center;margin:6px 0 0">We'll make your order and show you your order number.</p></form>`}
    <details${expired ? " open" : ""}><summary>Ask for changes</summary><form method="post"><input type="hidden" name="action" value="changes">
      <textarea name="note" rows="4" maxlength="2000" required placeholder="What would you like different? Size, colors, wording, quantity…"></textarea>
      <button class="btn ghost w" type="submit">Send my changes</button></form></details>
    <details><summary>No thanks</summary><form method="post"><input type="hidden" name="action" value="decline">
      <textarea name="note" rows="3" maxlength="2000" placeholder="Anything you'd like to tell us? (optional)"></textarea>
      <button class="btn ghost w" type="submit">No thanks</button></form></details>
    <p class="hint" style="margin-top:18px">Questions? Just reply to our email or call the shop.</p>`);
}

// ---------------------------------------------------------------- proofs customers answer online
async function proofPage(request, env, url, path) {
  const B = await bizGet(env);
  const [, token, part, idx] = path.match(/^\/p\/([A-Za-z0-9_-]{20,40})(?:\/(f)\/(\d+))?\/?$/) || [];
  const shut = (t, msg, st = 404) => pageHtml(t, `<h1>${htmlEsc(t)}</h1><p>${msg}</p>${bizFoot(B)}`, st);
  if (!token) return shut("Proof not found", "This link doesn't look right. Please reply to our email and we'll send it again.");
  const pl = ((await kvGet(env, "plink:" + token)) || {}).value;
  if (!pl) return shut("Proof not found", "This proof link isn't active any more. Please reply to our email and we'll help.");
  // One of the proof's files
  if (part === "f") {
    const f = (pl.files || []).find(x => x.i === +idx), o = f && env.THUMBS ? await env.THUMBS.get(`proof/${token}/${f.i}`).catch(() => null) : null;
    if (!o) return new Response("Not found", { status: 404 });
    return new Response(o.body, { headers: { "Content-Type": f.type || "application/octet-stream", "Cache-Control": "private, max-age=86400",
      "Content-Disposition": `inline; filename="${f.name.replace(/[^\w. -]/g, "_")}"`, "X-Content-Type-Options": "nosniff" } });
  }
  const row = await env.DB.prepare(`SELECT * FROM board_jobs WHERE id = ?`).bind(pl.id).first();
  if (!row) return shut("Proof not found", "This order isn't available any more. Please reply to our email and we'll help.");
  const first = String(row.contact || row.customer || "").split(/\s+/)[0], foot = `${bizFoot(B)}`;
  const latest = ((await kvGet(env, "plink_last:" + row.id)) || {}).value;
  if (latest && latest !== token) return shut("There's a newer proof", "We sent you a newer proof for this order. Please open the link in our latest email.", 200);

  if (request.method === "POST") {
    const f = await request.formData().catch(() => null);
    const action = f && String(f.get("action") || ""), note = cleanText(f && f.get("note"), 2000);
    if (pl.answer && pl.answer.action === "approve") return pageHtml("Thanks", `<h1>Thanks!</h1><p>You've already approved this proof. We're on it.</p>${foot}`);
    if ((pl.replies || 0) >= 10) return pageHtml("Thanks", `<h1>Thanks!</h1><p>We've got your messages and will get back to you soon.</p>${foot}`);
    const who = { name: row.contact || row.customer || "The customer" };
    if (action === "approve") {
      await kvPut(env, "plink:" + token, { ...pl, answer: { action, note, at: new Date().toISOString() }, replies: (pl.replies || 0) + 1 }, 0);
      await env.DB.prepare(`UPDATE board_jobs SET proof = 'approved', stage = CASE WHEN stage IN ('new', 'proof') THEN 'approved' ELSE stage END,
          stage_at = CASE WHEN stage IN ('new', 'proof') THEN ? ELSE stage_at END, sorted = 1, updated_at = datetime('now') WHERE id = ?`).bind(todayNY(), row.id).run();
      await logActivity(env, row.id, who, `Approved the proof online${note ? `: ${note}` : ""}`);
      await appEvent(env, { kind: "proof_ok", job_id: row.id, customer: row.customer, so: row.so, note });
      return pageHtml("Thank you", `<h1>Thank you${first ? ", " + htmlEsc(first) : ""}!</h1><p class="ok">Your proof is approved${row.so ? ` for order <b>#${htmlEsc(row.so)}</b>` : ""}.</p><p>We'll get started and let you know when it's ready.</p>${foot}`);
    }
    if (action === "changes") {
      if (!note) return pageHtml("Your proof", `<h1>What would you like changed?</h1><p>Please go back and type what you'd like different.</p>`, 400);
      await kvPut(env, "plink:" + token, { ...pl, answer: { action, note, at: new Date().toISOString() }, replies: (pl.replies || 0) + 1 }, 0);
      await logActivity(env, row.id, who, `Asked for proof changes online: ${note}`);
      await appEvent(env, { kind: "proof_changes", job_id: row.id, customer: row.customer, so: row.so, note });
      return pageHtml("Thanks", `<h1>Thanks${first ? ", " + htmlEsc(first) : ""}!</h1><p>We'll make the changes and send you a new proof.</p>${foot}`);
    }
    return pageHtml("Your proof", `<h1>Something went wrong</h1><p>Please go back and try again.</p>`, 400);
  }

  const files = pl.files || [];
  const shown = files.map(f => /^image\//.test(f.type)
    ? `<a href="/p/${token}/f/${f.i}" target="_blank" rel="noopener"><img class="pf" src="/p/${token}/f/${f.i}" alt="${htmlEsc(f.name)}"></a>`
    : `<p><a class="btn ghost w" href="/p/${token}/f/${f.i}" target="_blank" rel="noopener">Open ${htmlEsc(f.name)}</a></p>`).join("");
  const done = pl.answer && pl.answer.action === "approve";
  return pageHtml("Your proof", `<style>.pf{display:block;width:100%;border-radius:12px;border:1px solid rgba(231,163,184,.35);margin:0 0 12px;background:#fff}
    textarea{width:100%;box-sizing:border-box;margin:6px 0 10px;padding:12px;border-radius:12px;border:1px solid rgba(231,163,184,.35);background:#141112;color:#f6eef0;font:15px Lato,Arial,sans-serif}
    details{margin-top:12px;border:1px solid rgba(246,238,240,.12);border-radius:14px;padding:12px 16px}summary{cursor:pointer;font-weight:700;color:#e7a3b8}form{margin:0}
    .btn.w{display:block;width:100%;box-sizing:border-box}.btn.ghost{background:transparent;border:1px solid rgba(231,163,184,.5);color:#e7a3b8}</style>
    <p class="hint" style="margin:0">${htmlEsc(B.name)} · Proof${row.so ? ` for order #${htmlEsc(row.so)}` : ""}</p>
    <h1>${first ? `Hi ${htmlEsc(first)}, here's` : "Here's"} your proof</h1>
    <p class="hint">${row.what ? htmlEsc(row.what) + " · " : ""}Please check spelling, names, dates, colors and layout. Tap the picture to see it bigger.</p>
    ${shown || `<p class="hint">The proof is attached to our email.</p>`}
    ${done ? `<p class="ok">You approved this proof. Thank you! Need something changed after all? Just reply to our email.</p>` : `
    ${pl.answer && pl.answer.action === "changes" ? `<p class="hint">You asked for changes: “${htmlEsc(pl.answer.note)}”. We'll send a new proof. You can still approve this one.</p>` : ""}
    <form method="post"><input type="hidden" name="action" value="approve"><button class="btn w" type="submit">Approve this proof</button>
      <p class="hint" style="text-align:center;margin:6px 0 0">Approving means it's right as shown, and we start making it.</p></form>
    <details><summary>Ask for changes</summary><form method="post"><input type="hidden" name="action" value="changes">
      <textarea name="note" rows="4" maxlength="2000" required placeholder="What would you like different? Spelling, size, color, placement…"></textarea>
      <button class="btn ghost w" type="submit">Send my changes</button></form></details>`}
    <p class="hint" style="margin-top:18px">Questions? Just reply to our email or call the shop.</p>`, 200, false, true);
}

async function mailRoute(request, env, url, path, m, user) {
  const owner = user.role === "owner";
  if (path === "/api/orders/mail/status" && m === "GET") {
    const st = ((await kvGet(env, "ms_mail")) || {}).value || {};
    return json({ ready: msReady(env), connected: !!st.refresh, account: st.account || "", error: st.needs ? st.error || "" : "", needs: st.needs || "", canConnect: owner });
  }
  // Connect: an owner is sent to Microsoft to sign in to the shop's mailbox, then comes back here
  if (path === "/api/orders/mail/connect" && m === "GET") {
    if (!owner) return json({ error: "Only an owner can connect email." }, 403);
    if (!msReady(env)) return json({ error: "Email isn't set up on this site yet (MS_CLIENT_ID / MS_CLIENT_SECRET)." }, 400);
    const state = randomKey(), back = /^\/[\w\/#-]*$/.test(url.searchParams.get("back") || "") ? url.searchParams.get("back") : "/";
    await kvPut(env, "ms_state:" + state, { user: user.id, back }, 600);
    const q = new URLSearchParams({ client_id: env.MS_CLIENT_ID, response_type: "code", redirect_uri: msRedirect(url), response_mode: "query",
      scope: MS_SCOPES, state, prompt: "select_account" });
    return Response.redirect(`${msAuthBase(env)}/authorize?${q}`, 302);
  }
  if (path === "/api/orders/mail/callback" && m === "GET") {
    const state = url.searchParams.get("state") || "";
    const saved = state && ((await kvGet(env, "ms_state:" + state)) || {});
    if (!saved || !saved.value || saved.expires_at < Date.now() || saved.value.user !== user.id) return new Response("That sign-in link ran out. Go back and press Connect Outlook again.", { status: 400 });
    await env.DB.prepare(`DELETE FROM kv WHERE key = ?`).bind("ms_state:" + state).run();
    const back = saved.value.back + (saved.value.back.includes("#") ? "" : "#settings");
    if (url.searchParams.get("error")) return Response.redirect(url.origin + back, 302);   // they pressed Cancel
    const t = await msTokenCall(env, { grant_type: "authorization_code", code: url.searchParams.get("code") || "", redirect_uri: msRedirect(url) });
    if (t.error) return new Response("Microsoft didn't connect: " + t.error, { status: 400 });
    const me = await fetch(msGraph(env) + "/me", { headers: { Authorization: "Bearer " + t.access_token } }).then(r => r.json()).catch(() => ({}));
    await kvPut(env, "ms_mail", { refresh: t.refresh_token, access: t.access_token, exp: Date.now() + (t.expires_in || 3600) * 1000,
      account: me.mail || me.userPrincipalName || me.displayName || "", by: user.name, at: Date.now(), error: "", needs: "", refAt: Date.now() }, 0);
    await logTeam(env, user, `Connected email ${me.mail || me.userPrincipalName || ""}`.trim());
    return Response.redirect(url.origin + back, 302);
  }
  if (path === "/api/orders/mail/disconnect" && m === "POST") {
    if (!owner) return json({ error: "Only an owner can disconnect email." }, 403);
    await env.DB.prepare(`DELETE FROM kv WHERE key = 'ms_mail' OR key LIKE 'mailc:%'`).run();
    await logTeam(env, user, "Disconnected email");
    return json({ ok: true });
  }

  if (!can(user, "email")) return json({ error: "Your account isn't set up for email. Ask the owner." }, 403);
  const cached = async (key, seconds, fresh, load) => {
    if (!fresh) { const c = await kvGet(env, "mailc:" + key); if (c && c.expires_at > Date.now()) return c.value; }
    const v = await load();
    if (!v.error) await kvPut(env, "mailc:" + key, v, seconds);
    return v;
  };
  const forget = () => env.DB.prepare(`DELETE FROM kv WHERE key LIKE 'mailc:%'`).run();
  const fresh = url.searchParams.get("fresh") === "1";

  // The newest inbox emails, each matched to the order(s) with that customer's email
  if (path === "/api/orders/mail/inbox" && m === "GET") {
    const v = await cached("inbox", 60, fresh, async () => {
      const r = await msCall(env, "GET", `/me/mailFolders/inbox/messages?$top=60&$orderby=receivedDateTime desc&$select=${MS_SELECT}`);
      return r.ok ? { list: (r.data.value || []).map(msLite), at: Date.now() } : { error: r.error };
    });
    if (v.error) return json(v, 502);
    return json({ ...v, list: await mailMatch(env, v.list) });
  }
  // What the shop's email says about where open orders are (proof sent, approved, ready), kept 10 minutes
  if (path === "/api/orders/mail/signals" && m === "GET") {
    const v = await cached("signals", 600, fresh, () => mailSignals(env));
    return v.error ? json(v, 502) : json(v);
  }
  // Ready-made answers ("Your order is ready", "Got it"…), the same for everyone; the owner can change them
  if (path === "/api/orders/mail/templates" && m === "GET") return json({ list: await mailTemplates(env) });
  if (path === "/api/orders/mail/templates" && m === "PUT") {
    if (!can(user, "settings")) return json({ error: "Only someone who can change settings can change the answers." }, 403);
    const b = await readJson(request);
    const list = (Array.isArray(b.list) ? b.list : []).slice(0, 20).map(t => ({ name: cleanText(t && t.name, 60), text: String((t && t.text) || "").slice(0, 4000) })).filter(t => t.name && t.text.trim());
    await kvPut(env, "mail_templates", list, 0);
    return json({ list });
  }
  if (path === "/api/orders/mail/archive" && m === "POST") {
    if (!can(user, "edit")) return json({ error: "Your account isn't set up to do that. Ask the owner." }, 403);
    const id = msId((await readJson(request)).id);
    if (!id) return json({ error: "Unknown email." }, 400);
    const r = await msCall(env, "POST", `/me/messages/${encodeURIComponent(id)}/move`, { destinationId: "archive" });
    if (!r.ok) return json({ error: r.error }, 502);
    await forget();
    return json({ ok: true });
  }
  // Every email to or from one customer (any folder), newest first
  if (path === "/api/orders/mail/with" && m === "GET") {
    const emails = String(url.searchParams.get("email") || "").toLowerCase().split(/[,;\s]+/).filter(e => /^[^@\s"]+@[^@\s"]+\.[^@\s"]+$/.test(e)).slice(0, 3);
    if (!emails.length) return json({ list: [] });
    const v = await cached("with:" + emails.join(","), 120, fresh, async () => {
      const seen = new Map();
      for (const e of emails) {
        let r = await msCall(env, "GET", `/me/messages?$search=${encodeURIComponent(`"participants:${e}"`)}&$top=40&$select=${MS_SELECT},parentFolderId`);
        if (!r.ok && r.status === 400) r = await msCall(env, "GET", `/me/messages?$search=${encodeURIComponent(`"${e}"`)}&$top=40&$select=${MS_SELECT},parentFolderId`);
        if (!r.ok) return { error: r.error };
        for (const x of r.data.value || []) if (!seen.has(x.id)) seen.set(x.id, { ...msLite(x), sent: msAddr(x.from).email !== e });
      }
      return { list: [...seen.values()].sort((a, b) => (b.at || "").localeCompare(a.at || "")).slice(0, 50), at: Date.now() };
    });
    return v.error ? json(v, 502) : json(v);
  }
  // One email in full (as plain text, so nothing in it can run), and its attachments
  if (path === "/api/orders/mail/message" && m === "GET") {
    const id = msId(url.searchParams.get("id"));
    if (!id) return json({ error: "Unknown email." }, 400);
    const [r, a] = await Promise.all([
      msCall(env, "GET", `/me/messages/${encodeURIComponent(id)}?$select=${MS_SELECT},ccRecipients,body,replyTo`, null, { Prefer: 'outlook.body-content-type="text"' }),
      msCall(env, "GET", `/me/messages/${encodeURIComponent(id)}/attachments?$select=id,name,contentType,size,isInline`),
    ]);
    if (!r.ok) return json({ error: r.error }, 502);
    if (r.data.isRead === false) { await msCall(env, "PATCH", `/me/messages/${encodeURIComponent(id)}`, { isRead: true }); await forget(); }
    return json({ ...msLite(r.data), cc: (r.data.ccRecipients || []).map(msAddr), text: (r.data.body && r.data.body.content) || "",
      attachments: a.ok ? (a.data.value || []).filter(x => !x.isInline).map(x => ({ id: x.id, name: x.name, type: x.contentType, size: x.size })) : [] });
  }
  // An attachment: download it, or put it straight into the shopVOX order's files
  if (path === "/api/orders/mail/attachment" && (m === "GET" || m === "POST")) {
    const id = msId(url.searchParams.get("id")), aid = msId(url.searchParams.get("aid"));
    if (!id || !aid) return json({ error: "Unknown attachment." }, 400);
    const r = await msCall(env, "GET", `/me/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(aid)}`);
    if (!r.ok || !r.data.contentBytes) return json({ error: r.error || "That attachment can't be opened." }, 502);
    const bytes = Uint8Array.from(atob(r.data.contentBytes), c => c.charCodeAt(0));
    const name = cleanText(r.data.name, 200) || "attachment";
    if (m === "GET") return new Response(bytes, { headers: { "Content-Type": r.data.contentType || "application/octet-stream",
      "Content-Disposition": `attachment; filename="${name.replace(/["\\\r\n]/g, "_")}"`, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
    if (!can(user, "shopvox")) return json({ error: "Your account can't add files to shopVOX. Ask the owner." }, 403);
    const b = await readJson(request), so = svId(b.sv_id);
    if (!so || !shopvoxReady(env)) return json({ error: "That order isn't in shopVOX." }, 400);
    if (/\.(svg|html?)$/i.test(name)) return json({ error: "shopVOX doesn't take SVG or HTML files." }, 400);
    const form = new FormData();
    form.append("file", new File([bytes], name, { type: r.data.contentType || "application/octet-stream" }));
    const up = await svCall(env, "POST", `/sales_orders/${so}/assets`, form);
    if (!up.ok) return json({ error: shopvoxError(up) }, 502);
    await svForget(env, "so:" + so);
    const job = await env.DB.prepare(`SELECT id FROM board_jobs WHERE sv_id = ?`).bind(so).first();
    if (job) await logActivity(env, job.id, user, `Saved ${name} from an email to shopVOX files`);
    return json({ ok: true });
  }
  // Answer an email, or write a new one. It goes from the shop's mailbox and is kept in Sent.
  // An email with files (a proof, artwork): sent from the shop's mailbox, kept in Sent
  if (path === "/api/orders/mail/send-files" && m === "POST") {
    const form = await request.formData().catch(() => null);
    if (!form) return json({ error: "Nothing to send." }, 400);
    const text = String(form.get("text") || "").replace(/\r/g, "").slice(0, 20000).trim();
    const to = String(form.get("to") || "").toLowerCase().split(/[,;\s]+/).filter(e => /^[^@\s"]+@[^@\s"]+\.[^@\s"]+$/.test(e)).slice(0, 5);
    if (!to.length) return json({ error: "Add who it goes to." }, 400);
    if (!text) return json({ error: "Type the email first." }, 400);
    const files = form.getAll("file").filter(f => f && typeof f !== "string").slice(0, 8);
    const size = files.reduce((n, f) => n + f.size, 0);
    if (size > 3.4 * 1024 * 1024) return json({ error: "Those files are too big to email from the app (about 3 MB in all). Make the proof smaller (a JPG or PDF), or send it from shopVOX." }, 400);
    const attachments = [];
    for (const f of files) {
      const bytes = new Uint8Array(await f.arrayBuffer());
      let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      attachments.push({ "@odata.type": "#microsoft.graph.fileAttachment", name: cleanText(f.name, 150) || "file", contentType: f.type || "application/octet-stream", contentBytes: btoa(bin) });
    }
    const subject = cleanText(form.get("subject"), 200) || "Your order";
    const r = await msCall(env, "POST", "/me/sendMail", { saveToSentItems: true, message: {
      subject, body: { contentType: "Text", content: text }, toRecipients: to.map(address => ({ emailAddress: { address } })), attachments } });
    if (!r.ok) return json({ error: r.error }, 502);
    await forget();
    const jobId = Number(form.get("job_id")) || 0;
    const ptoken = String(form.get("proof_token") || "");
    if (/^[A-Za-z0-9_-]{20,40}$/.test(ptoken) && jobId) {
      const pl = ((await kvGet(env, "plink:" + ptoken)) || {}).value;
      if (pl && pl.id === jobId && !pl.files.length && env.THUMBS) {
        const kept = [];
        for (const [i, f] of files.entries()) {
          const ok = await env.THUMBS.put(`proof/${ptoken}/${i}`, await f.arrayBuffer(), { httpMetadata: { contentType: f.type || "application/octet-stream" } }).then(() => true).catch(() => false);
          if (ok) kept.push({ i, name: cleanText(f.name, 150) || "proof", type: f.type || "" });
        }
        await kvPut(env, "plink:" + ptoken, { ...pl, files: kept, sentAt: new Date().toISOString() }, 0);
      }
    }
    if (jobId) await logActivity(env, jobId, user, `Emailed the customer: ${subject}${files.length ? ` (${files.map(f => cleanText(f.name, 60)).join(", ")})` : ""}`);
    return json({ ok: true });
  }
  if ((path === "/api/orders/mail/reply" || path === "/api/orders/mail/send") && m === "POST") {
    const b = await readJson(request);
    const text = String(b.text || "").replace(/\r/g, "").slice(0, 20000).trim();
    if (!text) return json({ error: "Type the email first." }, 400);
    let r;
    if (path.endsWith("reply")) {
      const id = msId(b.id);
      if (!id) return json({ error: "Unknown email." }, 400);
      r = await msCall(env, "POST", `/me/messages/${encodeURIComponent(id)}/reply`, { comment: text });
    } else {
      const to = String(b.to || "").toLowerCase().split(/[,;\s]+/).filter(e => /^[^@\s"]+@[^@\s"]+\.[^@\s"]+$/.test(e)).slice(0, 5);
      if (!to.length) return json({ error: "Add who it goes to." }, 400);
      r = await msCall(env, "POST", "/me/sendMail", { saveToSentItems: true, message: {
        subject: cleanText(b.subject, 200) || "Your order", body: { contentType: "Text", content: text },
        toRecipients: to.map(address => ({ emailAddress: { address } })) } });
    }
    if (!r.ok) return json({ error: r.error }, 502);
    await forget();
    if (b.job_id) await logActivity(env, Number(b.job_id) || 0, user, path.endsWith("reply") ? "Answered an email" : `Emailed the customer: ${cleanText(b.subject, 120)}`);
    return json({ ok: true });
  }
  return json({ error: "Not found" }, 404);
}

// ---------------------------------------------------------------- cleanup & backup
// Test orders (Send a Test Order) out of Order Backup, and their leads out of shopVOX
async function deleteTestOrders(env) {
  const { results } = await env.DB.prepare(`SELECT id, ref, shopvox_id FROM requests WHERE ref LIKE 'WP-TEST-%' OR type LIKE '%(TEST)%'`).all();
  let leads = 0, leadErrors = 0;
  for (const r of results) {
    if (r.shopvox_id && shopvoxReady(env)) {
      const d = await shopvoxCall(env, "DELETE", `/sales_leads/${encodeURIComponent(r.shopvox_id)}`);
      if (d.ok || d.status === 404) leads++; else leadErrors++;
    }
    await deleteRequest(env, r.id);
  }
  return json({ ok: true, deleted: results.length, leads, leadErrors });
}
// Everything the site keeps (orders, custom orders, banners, settings), as one file.
// Customers' photos aren't in it (they'd make it huge); they stay in Order Backup.
async function backup(env) {
  const all = sql => env.DB.prepare(sql).all().then(r => r.results);
  const [requests, files, orders, kv, codes, board, users] = await Promise.all([
    all(`SELECT id, ref, type, name, email, phone, needed_by, fulfill, unit, summary, status, note, shopvox_id, promo, created_at FROM requests ORDER BY id`),
    all(`SELECT id, request_id, name, mime FROM request_files ORDER BY id`),
    all(`SELECT * FROM shop_orders ORDER BY id`),
    all(`SELECT key, value FROM kv WHERE key IN ('site', 'preorders', 'partners')`),
    all(`SELECT * FROM promo_codes ORDER BY id`),
    all(`SELECT * FROM board_jobs ORDER BY id`),
    all(`SELECT id, email, name, role, active, last_login, created_at FROM users ORDER BY id`),
  ]);
  const body = JSON.stringify({ made: new Date().toISOString(), requests, request_files: files, shop_orders: orders, promo_codes: codes, board_jobs: board, users,
    settings: Object.fromEntries(kv.map(r => [r.key, JSON.parse(r.value)])) }, null, 2);
  return new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store",
    "Content-Disposition": `attachment; filename="whimsical-pig-backup-${todayNY()}.json"` } });
}

// Read-only check that the Account ID and token work
async function shopvoxTest(env) {
  if (!shopvoxReady(env)) return json({ error: "Add SHOPVOX_ACCOUNT_ID and SHOPVOX_API_TOKEN in Cloudflare first." }, 503);
  const r = await shopvoxCall(env, "GET", "/companies?name=zzz-connection-test&active=true");
  await kvPut(env, "shopvox_last", { at: Date.now(), ok: r.ok, status: r.status }, 0);
  return r.ok ? json({ ok: true }) : json({ error: shopvoxError(r) }, 502);
}

// Photo links in shopVOX leads: long random keys, so only someone with the link can open them
async function serveSharedFile(env, id, key) {
  const f = await env.DB.prepare(`SELECT name, mime, data, share_key FROM request_files WHERE id = ?`).bind(id).first();
  if (!f || !f.share_key || !timingSafeEqual(f.share_key, key)) return new Response("Not found", { status: 404 });
  return new Response(await fileBytes(env, id, f.data), {
    headers: {
      "Content-Type": f.mime,
      "Content-Disposition": `inline; filename="${f.name.replace(/["\\\r\n]/g, "")}"`,
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex",
    },
  });
}

// ---------------------------------------------------------------- search engines
// Built for whatever address the site is on (workers.dev now, the shop's own domain later)

const PUBLIC_PAGES = ["", "story.html", "work.html", "design.html", "shop.html", "order.html", "help.html", "visit.html",
  "fort-drum.html", "guidons.html", "snowshoes.html", "plaques.html", "planner.html"];
function robots(url, env) {
  // The preview copy and the Order app stay out of Google
  if (env.PREVIEW || isOrdersHost(url, env)) return new Response("User-agent: *\nDisallow: /\n", { headers: { "Content-Type": "text/plain" } });
  return new Response(`User-agent: *\nDisallow: /admin\nDisallow: /admin.html\nDisallow: /api/\nDisallow: /sign.html\n\nSitemap: ${url.origin}/sitemap.xml\n`,
    { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=86400" } });
}
function sitemap(url) {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    PUBLIC_PAGES.map(p => `  <url><loc>${url.origin}/${p.replace(/\.html$/, "")}</loc></url>`).join("\n") + `\n</urlset>\n`;
  return new Response(xml, { headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=86400" } });
}

// ---------------------------------------------------------------- helpers

async function kvGet(env, key) {
  const row = await env.DB.prepare(`SELECT value, expires_at FROM kv WHERE key = ?`).bind(key).first();
  return row ? { value: JSON.parse(row.value), expires_at: row.expires_at } : null;
}
function kvPut(env, key, value, seconds) {
  return env.DB.prepare(`INSERT OR REPLACE INTO kv (key, value, expires_at) VALUES (?, ?, ?)`)
    .bind(key, JSON.stringify(value), seconds ? Date.now() + seconds * 1000 : 0).run();
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

async function readJson(request) {
  try { return await request.json(); } catch { return {}; }
}

async function hmac(key, message) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, new TextEncoder().encode(message));
}

function timingSafeEqual(a, b) {
  const ea = new TextEncoder().encode(a), eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] || 0) ^ (eb[i] || 0);
  return diff === 0;
}
