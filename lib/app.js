// A2Z Food Corner – shared API logic, used by both the Vercel function (api/index.js)
// and the local server (server.js).
// Storage: Postgres when DATABASE_URL / POSTGRES_URL is set, otherwise a local JSON file.

const crypto = require("crypto");
const path = require("path");
const fs = require("fs");

const PIN = String(process.env.APP_PIN || "1234");
const SECRET = process.env.SESSION_SECRET || crypto.createHash("sha256").update("a2z-salt:" + PIN).digest("hex");
const IS_PROD = process.env.NODE_ENV === "production" || !!process.env.VERCEL || !!process.env.RAILWAY_ENVIRONMENT;
const DB_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL || "";
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

if (!process.env.APP_PIN) console.warn("APP_PIN not set – using default PIN 1234. Set APP_PIN before going live.");

/* ---------------- Storage ---------------- */
function fileStore() {
  const file = process.env.DATA_FILE || path.join(__dirname, "..", "data", "db.json");
  let data = { menu: null, orders: {} };
  try { data = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) {}
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + ".tmp", JSON.stringify(data)); fs.renameSync(file + ".tmp", file);
  };
  return {
    kind: "file",
    async init() {},
    async getMenu() { return data.menu; },
    async setMenu(items) { data.menu = items; save(); },
    async getDay(day) { return Object.values(data.orders).filter(o => o.day === day); },
    async getOpenOrders() { return Object.values(data.orders).filter(o => o.status === "open").sort((a, b) => (a.ts || 0) - (b.ts || 0)); },
    async findOpenByTable(table) {
      const t = String(table || "").trim().toUpperCase();
      if (!t) return null;
      return Object.values(data.orders).find(o => o.status === "open" && String(o.table || "").trim().toUpperCase() === t) || null;
    },
    async getOrder(id) { return data.orders[id] || null; },
    async createOrder(o) {
      if (data.orders[o.id]) return data.orders[o.id];
      o.no = Object.values(data.orders).filter(x => x.day === o.day).reduce((m, x) => Math.max(m, x.no || 0), 0) + 1;
      data.orders[o.id] = o; save(); return o;
    },
    async updateOrder(o) { data.orders[o.id] = o; save(); },
    async getImage(id) {
      const f = path.join(path.dirname(file), "img", id);
      try { return { mime: fs.readFileSync(f + ".type", "utf8"), data: fs.readFileSync(f) }; } catch (e) { return null; }
    },
    async setImage(id, mime, buf) {
      const d = path.join(path.dirname(file), "img"); fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, id), buf); fs.writeFileSync(path.join(d, id + ".type"), mime);
    },
    async delImage(id) { const f = path.join(path.dirname(file), "img", id); try { fs.unlinkSync(f); fs.unlinkSync(f + ".type"); } catch (e) {} },
  };
}

function pgStore() {
  const { Pool } = require("pg");
  const local = /localhost|127\.0\.0\.1/.test(DB_URL);
  const pool = new Pool({ connectionString: DB_URL, ssl: local ? false : { rejectUnauthorized: false }, max: 3 });
  return {
    kind: "postgres",
    async init() {
      await pool.query(`CREATE TABLE IF NOT EXISTS a2z_menu (id INT PRIMARY KEY, items JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT now())`);
      await pool.query(`CREATE TABLE IF NOT EXISTS a2z_orders (
        id TEXT PRIMARY KEY, day DATE NOT NULL, no INT NOT NULL, data JSONB NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT now(), UNIQUE (day, no))`);
      await pool.query(`CREATE TABLE IF NOT EXISTS a2z_images (id TEXT PRIMARY KEY, mime TEXT NOT NULL, data BYTEA NOT NULL, updated_at TIMESTAMPTZ DEFAULT now())`);
    },
    async getMenu() { const r = await pool.query("SELECT items FROM a2z_menu WHERE id=1"); return r.rows[0] ? r.rows[0].items : null; },
    async setMenu(items) {
      await pool.query(`INSERT INTO a2z_menu (id, items, updated_at) VALUES (1, $1, now())
        ON CONFLICT (id) DO UPDATE SET items=EXCLUDED.items, updated_at=now()`, [JSON.stringify(items)]);
    },
    async getDay(day) { const r = await pool.query("SELECT data FROM a2z_orders WHERE day=$1 ORDER BY no", [day]); return r.rows.map(x => x.data); },
    async getOpenOrders() {
      const r = await pool.query("SELECT data FROM a2z_orders WHERE data->>'status' = 'open' ORDER BY updated_at");
      return r.rows.map(x => x.data);
    },
    async findOpenByTable(table) {
      const t = String(table || "").trim().toUpperCase();
      if (!t) return null;
      const r = await pool.query("SELECT data FROM a2z_orders WHERE data->>'status' = 'open' AND UPPER(COALESCE(data->>'table','')) = $1 LIMIT 1", [t]);
      return r.rows[0] ? r.rows[0].data : null;
    },
    async getOrder(id) { const r = await pool.query("SELECT data FROM a2z_orders WHERE id=$1", [id]); return r.rows[0] ? r.rows[0].data : null; },
    // Bill number is picked inside the INSERT; UNIQUE(day,no) makes two phones saving at once safe.
    async createOrder(o) {
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          const r = await pool.query(`
            INSERT INTO a2z_orders (id, day, no, data)
            SELECT $1, $2::date, n, jsonb_set($3::jsonb, '{no}', to_jsonb(n))
            FROM (SELECT COALESCE(MAX(no), 0) + 1 AS n FROM a2z_orders WHERE day = $2::date) t
            ON CONFLICT (id) DO NOTHING
            RETURNING data`, [o.id, o.day, JSON.stringify(o)]);
          if (r.rows[0]) return r.rows[0].data;
          return await this.getOrder(o.id); // already saved (retry from the phone)
        } catch (e) {
          if (e.code !== "23505") throw e;   // unique (day,no) clash → try the next number
          await new Promise(res => setTimeout(res, 30 + Math.random() * 70));
        }
      }
      throw new Error("Could not assign a bill number");
    },
    async updateOrder(o) { await pool.query("UPDATE a2z_orders SET data=$2, updated_at=now() WHERE id=$1", [o.id, JSON.stringify(o)]); },
    async getImage(id) { const r = await pool.query("SELECT mime, data FROM a2z_images WHERE id=$1", [id]); return r.rows[0] || null; },
    async setImage(id, mime, buf) {
      await pool.query(`INSERT INTO a2z_images (id, mime, data) VALUES ($1,$2,$3)
        ON CONFLICT (id) DO UPDATE SET mime=EXCLUDED.mime, data=EXCLUDED.data, updated_at=now()`, [id, mime, buf]);
    },
    async delImage(id) { await pool.query("DELETE FROM a2z_images WHERE id=$1", [id]); },
  };
}

const store = DB_URL ? pgStore() : fileStore();
let ready = null;
const init = () => (ready = ready || store.init().catch(e => { ready = null; throw e; }));

/* ---------------- Auth (shop PIN → signed cookie) ---------------- */
const TOKEN = crypto.createHmac("sha256", SECRET).update("a2z-session:" + PIN).digest("hex");
function readCookie(req, name) {
  const m = (req.headers.cookie || "").split(/;\s*/).find(c => c.startsWith(name + "="));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}
function authed(req) {
  const t = readCookie(req, "a2z_session");
  return !!t && t.length === TOKEN.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(TOKEN));
}
const attempts = new Map(); // ip -> {n, until}

/* ---------------- Helpers ---------------- */
function send(res, code, obj, headers = {}) {
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  if (req.body !== undefined) {                       // Vercel may have parsed it already
    const b = req.body;
    if (b && typeof b === "object" && !Buffer.isBuffer(b)) return Promise.resolve(b);
    try { return Promise.resolve(b ? JSON.parse(b.toString()) : {}); } catch (e) { return Promise.resolve(null); }
  }
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", c => { size += c.length; if (size > 1e6) { reject(new Error("too big")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); } catch (e) { resolve(null); } });
    req.on("error", reject);
  });
}
function clientIp(req) { return (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || (req.socket && req.socket.remoteAddress) || "?"; }
function validLines(lines) {
  return Array.isArray(lines) && lines.length > 0 && lines.length < 200 &&
    lines.every(l => l && typeof l.name === "string" && Number.isFinite(+l.price) && Number.isFinite(+l.qty) && +l.qty > 0);
}
function validPhone(phone) {
  const d = String(phone || "").replace(/\D/g, "");
  return d.length >= 10 && d.length <= 15;
}
function cleanOrderFields(dst, src) {
  dst.customer = String(src.customer || "").trim().slice(0, 80);
  dst.phone = String(src.phone || "").trim().slice(0, 30);
  dst.type = ["Dine-in", "Takeaway", "Delivery"].includes(src.type) ? src.type : "Dine-in";
  dst.table = String(src.table || "").trim().slice(0, 20);
  dst.pay = ["Cash", "UPI", "Card"].includes(src.pay) ? src.pay : "Cash";
}
function validOrder(o) {
  return o && typeof o.id === "string" && /^[\w-]{4,40}$/.test(o.id) && DAY_RE.test(o.day || "") &&
    validLines(o.lines) && Number.isFinite(+o.total);
}

/* ---------------- WhatsApp Cloud API ---------------- */
function waConfig() {
  return {
    token: process.env.WHATSAPP_TOKEN || "",
    phoneId: process.env.WHATSAPP_PHONE_ID || "",
    template: process.env.WHATSAPP_TEMPLATE || "",
    lang: process.env.WHATSAPP_LANG || "en",
    version: process.env.WHATSAPP_API_VERSION || "v21.0",
    from: process.env.WHATSAPP_BUSINESS_PHONE || "9422922091",
  };
}
function toWaNumber(phone) {
  const d = String(phone || "").replace(/\D/g, "");
  if (d.length === 10) return "91" + d;
  if (d.length === 11 && d.startsWith("0")) return "91" + d.slice(1);
  if (d.length >= 11 && d.length <= 15) return d;
  return null;
}
function billCode(o) {
  const [y, m, d] = String(o.day || "").split("-");
  return (y && m && d) ? `${d}${m}${y.slice(2)}-${String(o.no || 0).padStart(3, "0")}` : String(o.no || 0);
}
function cleanParam(s) {
  return String(s || "-").replace(/[\r\n\t]+/g, ", ").replace(/ {2,}/g, " ").trim().slice(0, 900) || "-";
}
function formatWaMessage(o, fromPhone) {
  const lines = (o.lines || []).map(l => `• ${l.qty}× ${l.name} - Rs. ${(Number(l.price) * Number(l.qty)).toFixed(2)}`);
  const parts = [
    `*Thank you for visiting A2Z Café!*`,
    ``,
    `*Bill:* ${billCode(o)}`,
    `*Type:* ${o.table ? `${o.type} (${o.table})` : o.type}`,
    o.customer ? `*Customer:* ${o.customer}` : "",
    ``,
    `*Items:*`,
    ...lines,
    ``,
    `*Subtotal:* Rs. ${Number(o.sub || 0).toFixed(2)}`,
    Number(o.disc) > 0 ? `*Discount:* -Rs. ${Number(o.disc).toFixed(2)}` : "",
    Number(o.gstRate) > 0 ? `*GST (${o.gstRate}%):* Rs. ${Number(o.gst || 0).toFixed(2)}` : "",
    `*Total Paid:* Rs. ${Number(o.total || 0).toFixed(2)} (${o.pay})`,
    ``,
    `100% Pure Veg | Freshly Prepared`,
    `Thank you! Visit again.`,
    `A2Z Café · WhatsApp: ${fromPhone}`,
  ].filter(v => v !== "");
  return parts.join("\n");
}
async function sendWhatsAppBill(o) {
  const cfg = waConfig();
  if (!cfg.token || !cfg.phoneId) return { status: "skipped", reason: "WhatsApp API not configured" };
  const to = toWaNumber(o.phone);
  if (!to) return { status: "failed", error: "Invalid customer mobile number" };

  let payload;
  if (cfg.template) {
    const itemsText = (o.lines || []).map(l => `${l.qty}x ${l.name} (Rs.${(Number(l.price) * Number(l.qty)).toFixed(0)})`).join(", ");
    const orderInfo = `${o.table ? `${o.type} (${o.table})` : o.type} · ${o.pay}`;
    payload = {
      messaging_product: "whatsapp",
      to,
      type: "template",
      template: {
        name: cfg.template,
        language: { code: cfg.lang },
        components: [{
          type: "body",
          parameters: [
            { type: "text", text: cleanParam(o.customer || "Guest") },
            { type: "text", text: cleanParam(billCode(o)) },
            { type: "text", text: cleanParam(itemsText) },
            { type: "text", text: cleanParam(`Rs. ${Number(o.total || 0).toFixed(2)}`) },
            { type: "text", text: cleanParam(orderInfo) },
          ],
        }],
      },
    };
  } else {
    payload = {
      messaging_product: "whatsapp",
      to,
      type: "text",
      text: { preview_url: false, body: formatWaMessage(o, cfg.from) },
    };
  }

  try {
    const res = await fetch(`https://graph.facebook.com/${cfg.version}/${cfg.phoneId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) {
      const errMsg = (j.error && (j.error.message || j.error.error_user_msg)) || `HTTP ${res.status}`;
      o.wa = { status: "failed", error: String(errMsg).slice(0, 200), to, ts: Date.now() };
    } else {
      o.wa = { status: "sent", id: (j.messages && j.messages[0] && j.messages[0].id) || "", to, ts: Date.now(), from: cfg.from };
    }
  } catch (e) {
    o.wa = { status: "failed", error: String(e.message || "Network error").slice(0, 200), to, ts: Date.now() };
  }
  await store.updateOrder(o);
  return o.wa;
}

/* ---------------- API ---------------- */
async function handleApi(req, res, pathname) {
  const m = req.method;
  if (pathname === "/healthz") {
    try { await init(); return send(res, 200, { ok: true, storage: store.kind }); }
    catch (e) { return send(res, 500, { ok: false, storage: store.kind, error: "Database not reachable: " + e.message }); }
  }
  if (process.env.VERCEL && store.kind === "file")
    return send(res, 500, { error: "No database connected. In Vercel, add a Postgres (Neon) database to this project and redeploy." });
  await init();

  if (pathname === "/api/login" && m === "POST") {
    const ip = clientIp(req), a = attempts.get(ip) || { n: 0, until: 0 };
    if (a.until > Date.now()) return send(res, 429, { error: "Too many wrong PINs. Wait a minute and try again." });
    const body = await readBody(req) || {};
    if (String(body.pin || "") !== PIN) {
      a.n++; if (a.n >= 5) { a.until = Date.now() + 60000; a.n = 0; }
      attempts.set(ip, a);
      return send(res, 401, { error: "Wrong PIN." });
    }
    attempts.delete(ip);
    return send(res, 200, { ok: true }, { "Set-Cookie": `a2z_session=${TOKEN}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 180}${IS_PROD ? "; Secure" : ""}` });
  }
  if (pathname === "/api/logout" && m === "POST")
    return send(res, 200, { ok: true }, { "Set-Cookie": "a2z_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0" });

  if (!authed(req)) return send(res, 401, { error: "Please log in." });

  if (pathname === "/api/session") {
    const cfg = waConfig();
    return send(res, 200, { ok: true, storage: store.kind, whatsappConfigured: !!(cfg.token && cfg.phoneId) });
  }

  if (pathname === "/api/menu" && m === "GET") return send(res, 200, { items: await store.getMenu() });
  if (pathname === "/api/menu" && m === "PUT") {
    const items = (await readBody(req) || {}).items;
    if (!Array.isArray(items) || items.length > 1000) return send(res, 400, { error: "Menu must be a list of items." });
    const clean = items.map(i => ({
      id: String(i.id || "").slice(0, 40), cat: String(i.cat || "Other").slice(0, 60),
      name: String(i.name || "").slice(0, 120), price: Math.max(0, Number(i.price) || 0), desc: String(i.desc || "").slice(0, 200),
      img: String(i.img || "").slice(0, 120),
    })).filter(i => i.id && i.name);
    await store.setMenu(clean);
    return send(res, 200, { ok: true, items: clean });
  }

  let mm;
  if ((mm = pathname.match(/^\/api\/img\/([\w-]{1,40})$/))) {
    const id = mm[1];
    if (m === "GET") {
      const img = await store.getImage(id);
      if (!img) return send(res, 404, { error: "No photo" });
      res.writeHead(200, { "Content-Type": img.mime, "Cache-Control": "private, max-age=31536000, immutable" });
      return res.end(img.data);
    }
    if (m === "PUT") {
      const body = await readBody(req) || {};
      const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(body.data || ""));
      if (!match) return send(res, 400, { error: "Photo must be a JPG, PNG or WebP image." });
      const buf = Buffer.from(match[2], "base64");
      if (buf.length > 600 * 1024) return send(res, 400, { error: "Photo is too large. Pick a smaller one." });
      await store.setImage(id, match[1], buf);
      return send(res, 200, { ok: true });
    }
    if (m === "DELETE") { await store.delImage(id); return send(res, 200, { ok: true }); }
  }
  if ((mm = pathname.match(/^\/api\/days\/([\d-]+)$/)) && m === "GET") {
    if (!DAY_RE.test(mm[1])) return send(res, 400, { error: "Bad date." });
    return send(res, 200, { day: mm[1], orders: await store.getDay(mm[1]) });
  }
  if (pathname === "/api/orders/open" && m === "GET") {
    return send(res, 200, { orders: await store.getOpenOrders() });
  }
  if (pathname === "/api/orders" && m === "POST") {
    const o = await readBody(req);
    if (!validOrder(o)) return send(res, 400, { error: "Order is missing items or details." });
    cleanOrderFields(o, o);
    if (!validPhone(o.phone)) return send(res, 400, { error: "Customer mobile number is required (at least 10 digits)." });
    o.status = o.status === "open" ? "open" : "paid";
    o.openedTs = Number(o.openedTs) || Number(o.ts) || Date.now();
    o.ts = Number(o.ts) || o.openedTs;
    o.wasPaid = o.status === "paid";
    if (o.status === "open" && o.table) {
      const existing = await store.findOpenByTable(o.table);
      if (existing && existing.id !== o.id) {
        return send(res, 409, { error: `Table ${o.table} already has an open order.`, order: existing });
      }
    }
    const saved = await store.createOrder(o);
    if (saved.status === "paid" && (!saved.wa || saved.wa.status !== "sent")) {
      await sendWhatsAppBill(saved);
    }
    return send(res, 200, { ok: true, order: saved });
  }
  if ((mm = pathname.match(/^\/api\/orders\/([\w-]+)\/whatsapp$/)) && m === "POST") {
    const o = await store.getOrder(mm[1]);
    if (!o) return send(res, 404, { error: "Bill not found." });
    const cfg = waConfig();
    if (!cfg.token || !cfg.phoneId) return send(res, 400, { error: "WhatsApp Cloud API is not configured on the server." });
    const wa = await sendWhatsAppBill(o);
    return send(res, wa.status === "sent" ? 200 : 502, { ok: wa.status === "sent", order: o, wa, error: wa.error });
  }
  if ((mm = pathname.match(/^\/api\/orders\/([\w-]+)$/)) && m === "PATCH") {
    const o = await store.getOrder(mm[1]);
    if (!o) return send(res, 404, { error: "Bill not found." });
    const body = await readBody(req) || {};
    const nextStatus = body.status || o.status;
    if (!["open", "paid", "void"].includes(nextStatus)) return send(res, 400, { error: "Status must be open, paid or void." });

    if (body.lines !== undefined) {
      if (o.status !== "open") return send(res, 409, { error: "This table order was already closed." });
      if (!validLines(body.lines) || !Number.isFinite(+body.total)) return send(res, 400, { error: "Order is missing items or details." });
      if (!validPhone(body.phone !== undefined ? body.phone : o.phone)) return send(res, 400, { error: "Customer mobile number is required (at least 10 digits)." });
      o.lines = body.lines;
      o.sub = Number(body.sub) || 0;
      o.disc = Number(body.disc) || 0;
      o.gstRate = Number(body.gstRate) || 0;
      o.gst = Number(body.gst) || 0;
      o.round = Number(body.round) || 0;
      o.total = Number(body.total) || 0;
      cleanOrderFields(o, body);
    } else if (o.status === "void" && nextStatus === "open" && o.table) {
      const existing = await store.findOpenByTable(o.table);
      if (existing && existing.id !== o.id) return send(res, 409, { error: `Table ${o.table} already has an open order.` });
    }

    const becamePaid = o.status === "open" && nextStatus === "paid";
    if (becamePaid) {
      o.openedTs = o.openedTs || o.ts;
      o.ts = Date.now();
      o.wasPaid = true;
    } else if (nextStatus === "paid" && o.wasPaid === undefined) {
      o.wasPaid = true;
    }
    o.status = nextStatus;
    await store.updateOrder(o);
    if (becamePaid) {
      await sendWhatsAppBill(o);
    }
    return send(res, 200, { ok: true, order: o });
  }
  send(res, 404, { error: "Not found" });
}

async function safeHandle(req, res, pathname) {
  try { await handleApi(req, res, pathname); }
  catch (e) { console.error(e); if (!res.headersSent) send(res, 500, { error: "Server error. Try again." }); }
}

module.exports = { safeHandle, send, store, init };
