'use strict';
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const PORT = process.env.PORT || 3000;
const DATABASE_URL = process.env.DATABASE_URL;
const JWT_SECRET = process.env.JWT_SECRET;
const TZ = 'Asia/Baghdad';

if (!DATABASE_URL || !JWT_SECRET) {
  console.error('Missing environment variables: DATABASE_URL and JWT_SECRET are required.');
  process.exit(1);
}

let connStr = DATABASE_URL;
try {
  const u = new URL(connStr);
  u.searchParams.delete('sslmode');
  u.searchParams.delete('channel_binding');
  connStr = u.toString();
} catch (e) { /* keep as is */ }

// All tables live in their own schema so they never clash with other apps on the same database.
const SCHEMA = (process.env.DB_SCHEMA || 'gardenia').toLowerCase();
if (!/^[a-z_][a-z0-9_]*$/.test(SCHEMA)) {
  console.error('DB_SCHEMA must contain only lowercase letters, digits and underscores.');
  process.exit(1);
}

const pool = new Pool({
  connectionString: connStr,
  ssl: process.env.DB_SSL === 'false' ? false : { rejectUnauthorized: false },
  max: 8
});
pool.on('connect', (client) => { client.query('SET search_path TO ' + SCHEMA); });
pool.on('error', (e) => console.error('Idle DB client error:', e.message));

class HttpError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function toInt(v, def) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : def;
}
function nonneg(v, label, def) {
  if (v === undefined || v === null || v === '') {
    if (def === undefined) throw new HttpError(400, 'اكتب ' + label);
    return def;
  }
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1e9) throw new HttpError(400, label + ' غير صالح');
  return Math.trunc(n);
}
function cleanPhoto(v) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  if (typeof v === 'string' && v.length <= 700000 && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(v)) return v;
  throw new HttpError(400, 'الصورة غير صالحة');
}
function checkDate(d) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d || ''))) throw new HttpError(400, 'التاريخ غير صالح');
  return d;
}

async function audit(exec, username, action, details) {
  await exec.query('INSERT INTO audit(username, action, details) VALUES($1,$2,$3)', [username, action, details || '']);
}

async function initDb() {
  await pool.query('CREATE SCHEMA IF NOT EXISTS ' + SCHEMA);
  await pool.query(`CREATE TABLE IF NOT EXISTS users(
    id SERIAL PRIMARY KEY,
    username TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'staff',
    active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower ON users (lower(username))');
  await pool.query(`CREATE TABLE IF NOT EXISTS products(
    id SERIAL PRIMARY KEY,
    barcode TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT '',
    price INTEGER NOT NULL DEFAULT 0,
    cost INTEGER NOT NULL DEFAULT 0,
    qty INTEGER NOT NULL DEFAULT 0,
    low_threshold INTEGER NOT NULL DEFAULT 3,
    photo TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS sales(
    id SERIAL PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    username TEXT NOT NULL DEFAULT '',
    subtotal INTEGER NOT NULL DEFAULT 0,
    discount INTEGER NOT NULL DEFAULT 0,
    total INTEGER NOT NULL DEFAULT 0,
    voided BOOLEAN NOT NULL DEFAULT FALSE
  )`);
  await pool.query('CREATE INDEX IF NOT EXISTS sales_created_idx ON sales (created_at)');
  await pool.query(`CREATE TABLE IF NOT EXISTS sale_items(
    id SERIAL PRIMARY KEY,
    sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
    product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
    barcode TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL DEFAULT '',
    price INTEGER NOT NULL DEFAULT 0,
    cost INTEGER NOT NULL DEFAULT 0,
    qty INTEGER NOT NULL DEFAULT 1
  )`);
  await pool.query('CREATE INDEX IF NOT EXISTS sale_items_sale_idx ON sale_items (sale_id)');
  await pool.query('CREATE INDEX IF NOT EXISTS sale_items_product_idx ON sale_items (product_id)');
  await pool.query(`CREATE TABLE IF NOT EXISTS audit(
    id SERIAL PRIMARY KEY,
    ts TIMESTAMPTZ NOT NULL DEFAULT now(),
    username TEXT NOT NULL DEFAULT '',
    action TEXT NOT NULL DEFAULT '',
    details TEXT NOT NULL DEFAULT ''
  )`);

  // ----- v2 additions (safe to run repeatedly) -----
  await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS expiry DATE');
  await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS cost_usd NUMERIC(12,2) NOT NULL DEFAULT 0');
  await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS promo_price INTEGER');
  await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS promo_until DATE');
  await pool.query(`CREATE TABLE IF NOT EXISTS customers(
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await pool.query('ALTER TABLE sales ADD COLUMN IF NOT EXISTS customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL');
  await pool.query("ALTER TABLE sales ADD COLUMN IF NOT EXISTS method TEXT NOT NULL DEFAULT 'cash'");
  await pool.query('ALTER TABLE sales ADD COLUMN IF NOT EXISTS paid INTEGER');
  await pool.query('UPDATE sales SET paid = total WHERE paid IS NULL');
  await pool.query('ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS returned_qty INTEGER NOT NULL DEFAULT 0');
  await pool.query('CREATE INDEX IF NOT EXISTS sales_customer_idx ON sales (customer_id)');
  await pool.query(`CREATE TABLE IF NOT EXISTS customer_payments(
    id SERIAL PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    amount INTEGER NOT NULL,
    method TEXT NOT NULL DEFAULT 'cash',
    username TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    ts TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS returns(
    id SERIAL PRIMARY KEY,
    sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
    ts TIMESTAMPTZ NOT NULL DEFAULT now(),
    username TEXT NOT NULL DEFAULT '',
    refund INTEGER NOT NULL DEFAULT 0,
    debt_offset INTEGER NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT ''
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS return_items(
    id SERIAL PRIMARY KEY,
    return_id INTEGER NOT NULL REFERENCES returns(id) ON DELETE CASCADE,
    sale_item_id INTEGER,
    product_id INTEGER,
    name TEXT NOT NULL DEFAULT '',
    qty INTEGER NOT NULL,
    price INTEGER NOT NULL DEFAULT 0,
    cost INTEGER NOT NULL DEFAULT 0
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS expenses(
    id SERIAL PRIMARY KEY,
    day DATE NOT NULL,
    category TEXT NOT NULL DEFAULT '',
    amount INTEGER NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    from_cash BOOLEAN NOT NULL DEFAULT TRUE,
    username TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS purchases(
    id SERIAL PRIMARY KEY,
    ts TIMESTAMPTZ NOT NULL DEFAULT now(),
    username TEXT NOT NULL DEFAULT '',
    supplier TEXT NOT NULL DEFAULT '',
    total INTEGER NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT ''
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS purchase_items(
    id SERIAL PRIMARY KEY,
    purchase_id INTEGER NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
    product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
    barcode TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL DEFAULT '',
    qty INTEGER NOT NULL,
    cost INTEGER NOT NULL DEFAULT 0,
    expiry DATE
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS cash_closes(
    id SERIAL PRIMARY KEY,
    day DATE NOT NULL,
    ts TIMESTAMPTZ NOT NULL DEFAULT now(),
    username TEXT NOT NULL DEFAULT '',
    expected INTEGER NOT NULL DEFAULT 0,
    counted INTEGER NOT NULL DEFAULT 0,
    diff INTEGER NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT ''
  )`);
  await pool.query('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT \'\')');
  await pool.query('CREATE SEQUENCE IF NOT EXISTS barcode_seq START 1');

  // ----- v3 additions (safe to run repeatedly) -----
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_attempts INTEGER NOT NULL DEFAULT 0');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ');
  await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS wholesale_price INTEGER');
  await pool.query("ALTER TABLE products ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT ''");
  await pool.query("ALTER TABLE products ADD COLUMN IF NOT EXISTS promo_label TEXT NOT NULL DEFAULT ''");
  await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS online BOOLEAN NOT NULL DEFAULT TRUE');
  await pool.query(`CREATE TABLE IF NOT EXISTS product_photos(
    id SERIAL PRIMARY KEY,
    product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    photo TEXT NOT NULL,
    pos INTEGER NOT NULL DEFAULT 0
  )`);
  await pool.query('CREATE INDEX IF NOT EXISTS product_photos_idx ON product_photos (product_id)');
  await pool.query('ALTER TABLE sales ADD COLUMN IF NOT EXISTS client_ref TEXT');
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS sales_client_ref_idx ON sales (client_ref) WHERE client_ref IS NOT NULL');
  await pool.query("ALTER TABLE sales ADD COLUMN IF NOT EXISTS tier TEXT NOT NULL DEFAULT 'retail'");
  await pool.query("ALTER TABLE sales ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'store'");
  await pool.query('ALTER TABLE sales ADD COLUMN IF NOT EXISTS order_id INTEGER');
  await pool.query(`CREATE TABLE IF NOT EXISTS installment_entries(
    id SERIAL PRIMARY KEY,
    sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
    customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    due DATE NOT NULL,
    amount INTEGER NOT NULL,
    paid_amount INTEGER NOT NULL DEFAULT 0
  )`);
  await pool.query('CREATE INDEX IF NOT EXISTS inst_customer_idx ON installment_entries (customer_id)');
  await pool.query('ALTER TABLE purchases ADD COLUMN IF NOT EXISTS paid INTEGER');
  await pool.query('UPDATE purchases SET paid = total WHERE paid IS NULL');
  await pool.query(`CREATE TABLE IF NOT EXISTS supplier_payments(
    id SERIAL PRIMARY KEY,
    supplier TEXT NOT NULL,
    amount INTEGER NOT NULL,
    username TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    ts TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS zones(
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    fee INTEGER NOT NULL DEFAULT 0,
    active BOOLEAN NOT NULL DEFAULT TRUE
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS coupons(
    id SERIAL PRIMARY KEY,
    code TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'pct',
    value INTEGER NOT NULL DEFAULT 0,
    min_total INTEGER NOT NULL DEFAULT 0,
    max_uses INTEGER,
    used INTEGER NOT NULL DEFAULT 0,
    expires DATE,
    active BOOLEAN NOT NULL DEFAULT TRUE
  )`);
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS coupons_code_idx ON coupons (lower(code))');
  await pool.query(`CREATE TABLE IF NOT EXISTS orders(
    id SERIAL PRIMARY KEY,
    ts TIMESTAMPTZ NOT NULL DEFAULT now(),
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    address TEXT NOT NULL DEFAULT '',
    zone_name TEXT NOT NULL DEFAULT '',
    delivery_fee INTEGER NOT NULL DEFAULT 0,
    coupon_code TEXT NOT NULL DEFAULT '',
    coupon_discount INTEGER NOT NULL DEFAULT 0,
    subtotal INTEGER NOT NULL DEFAULT 0,
    total INTEGER NOT NULL DEFAULT 0,
    pay_method TEXT NOT NULL DEFAULT 'cod',
    pay_ref TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'new',
    note TEXT NOT NULL DEFAULT '',
    admin_note TEXT NOT NULL DEFAULT '',
    sale_id INTEGER,
    handled_by TEXT NOT NULL DEFAULT ''
  )`);
  await pool.query('CREATE INDEX IF NOT EXISTS orders_status_idx ON orders (status)');
  await pool.query(`CREATE TABLE IF NOT EXISTS order_items(
    id SERIAL PRIMARY KEY,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    product_id INTEGER,
    barcode TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL DEFAULT '',
    price INTEGER NOT NULL DEFAULT 0,
    qty INTEGER NOT NULL DEFAULT 1
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS push_subs(
    id SERIAL PRIMARY KEY,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS backups(
    id SERIAL PRIMARY KEY,
    ts TIMESTAMPTZ NOT NULL DEFAULT now(),
    kind TEXT NOT NULL DEFAULT 'auto',
    username TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL DEFAULT 0,
    data BYTEA NOT NULL
  )`);

  const c = await pool.query('SELECT count(*)::int AS n FROM users');
  if (c.rows[0].n === 0) {
    const uname = (process.env.ADMIN_USER || 'admin').trim();
    let pw = process.env.ADMIN_PASSWORD;
    let generated = false;
    if (!pw || pw.length < 6) { pw = crypto.randomBytes(8).toString('base64url'); generated = true; }
    const hash = await bcrypt.hash(pw, 10);
    await pool.query('INSERT INTO users(username, password_hash, role) VALUES($1,$2,$3)', [uname, hash, 'admin']);
    console.log('Admin account created: ' + uname + (generated ? ' / generated password: ' + pw + '  (change it after login)' : ''));
  }
}

// ---------- app ----------
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'same-origin');
  res.set('Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
  next();
});
app.use(express.json({ limit: '1mb' }));

app.get('/healthz', (req, res) => res.send('ok'));

app.get('/photo/:id', ah(async (req, res) => {
  const id = toInt(req.params.id, 0);
  const r = await pool.query('SELECT photo FROM products WHERE id=$1', [id]);
  const ph = r.rows[0] && r.rows[0].photo;
  const m = ph && /^data:(image\/[a-z]+);base64,(.+)$/.exec(ph);
  if (!m) return res.status(404).end();
  res.set('Content-Type', m[1]);
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.send(Buffer.from(m[2], 'base64'));
}));

app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, p) => { if (/\.(html|js)$/.test(p)) res.set('Cache-Control', 'no-cache'); }
}));

// ---------- auth ----------
const fails = new Map();
function tooMany(ip) {
  const f = fails.get(ip);
  if (!f) return false;
  if (Date.now() - f.t > 10 * 60 * 1000) { fails.delete(ip); return false; }
  return f.n >= 8;
}
function addFail(ip) {
  const f = fails.get(ip);
  if (!f || Date.now() - f.t > 10 * 60 * 1000) fails.set(ip, { n: 1, t: Date.now() });
  else f.n++;
}

const auth = ah(async (req, res, next) => {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) throw new HttpError(401, 'سجّل الدخول');
  let p;
  try { p = jwt.verify(h.slice(7), JWT_SECRET); } catch (e) { throw new HttpError(401, 'انتهت الجلسة'); }
  const r = await pool.query('SELECT id, username, role, active FROM users WHERE id=$1', [p.uid]);
  const u = r.rows[0];
  if (!u || !u.active) throw new HttpError(401, 'الحساب غير مفعّل');
  req.user = u;
  next();
});
const adminOnly = (req, res, next) => {
  if (req.user.role !== 'admin') return next(new HttpError(403, 'هذه العملية للمشرف فقط'));
  next();
};

// Staff need an admin's password to cancel/return sales or give big discounts.
async function requireApproval(req, why) {
  if (req.user.role === 'admin') return req.user.username;
  const pw = String((req.body && req.body.approver_password) || '');
  if (!pw) throw new HttpError(403, why || 'هذه العملية تحتاج موافقة المشرف', 'APPROVAL');
  if (tooMany(req.ip)) throw new HttpError(429, 'محاولات كثيرة، حاول بعد 10 دقائق');
  const admins = (await pool.query("SELECT username, password_hash FROM users WHERE role='admin' AND active")).rows;
  for (const a of admins) {
    if (await bcrypt.compare(pw, a.password_hash)) return a.username;
  }
  addFail(req.ip);
  throw new HttpError(403, 'كلمة مرور المشرف غير صحيحة', 'APPROVAL');
}
function addMonths(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(d, last));
  return t.toISOString().slice(0, 10);
}
async function allocateEntries(exec, customerId, amount, saleId) {
  let left = amount;
  const rows = (await exec.query(
    'SELECT id, amount, paid_amount FROM installment_entries WHERE customer_id=$1 AND paid_amount < amount' + (saleId ? ' AND sale_id=$2' : '') + ' ORDER BY due, id FOR UPDATE',
    saleId ? [customerId, saleId] : [customerId])).rows;
  for (const r of rows) {
    if (left <= 0) break;
    const take = Math.min(left, r.amount - r.paid_amount);
    await exec.query('UPDATE installment_entries SET paid_amount = paid_amount + $1 WHERE id=$2', [take, r.id]);
    left -= take;
  }
}

app.post('/api/login', ah(async (req, res) => {
  const ip = req.ip;
  if (tooMany(ip)) throw new HttpError(429, 'محاولات كثيرة، حاول بعد 10 دقائق');
  const b = req.body || {};
  const r = await pool.query('SELECT * FROM users WHERE lower(username)=lower($1)', [String(b.username || '').trim()]);
  const u = r.rows[0];
  if (u && u.locked_until && new Date(u.locked_until) > new Date()) {
    const mins = Math.max(1, Math.ceil((new Date(u.locked_until) - new Date()) / 60000));
    throw new HttpError(423, 'الحساب مقفل مؤقتاً بسبب محاولات خاطئة كثيرة. حاول بعد ' + mins + ' دقيقة أو اطلب من المشرف فك القفل', 'LOCKED');
  }
  const ok = !!(u && u.active && await bcrypt.compare(String(b.password || ''), u.password_hash));
  if (!ok) {
    addFail(ip);
    if (u && u.active) {
      const n = (u.failed_attempts || 0) + 1;
      if (n >= 5) {
        await pool.query("UPDATE users SET failed_attempts = 0, locked_until = now() + interval '15 minutes' WHERE id=$1", [u.id]);
        await audit(pool, u.username, 'قفل الحساب', '5 محاولات دخول خاطئة - مقفل 15 دقيقة');
        throw new HttpError(423, 'تم قفل الحساب 15 دقيقة بسبب 5 محاولات خاطئة', 'LOCKED');
      }
      await pool.query('UPDATE users SET failed_attempts = $1 WHERE id=$2', [n, u.id]);
      throw new HttpError(401, 'اسم المستخدم أو كلمة المرور غير صحيحة (باقي ' + (5 - n) + ' محاولات قبل القفل)');
    }
    throw new HttpError(401, 'اسم المستخدم أو كلمة المرور غير صحيحة');
  }
  if (u.failed_attempts || u.locked_until) await pool.query('UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id=$1', [u.id]);
  fails.delete(ip);
  const token = jwt.sign({ uid: u.id }, JWT_SECRET, { expiresIn: '30d' });
  res.json({ token, user: { id: u.id, username: u.username, role: u.role } });
}));

app.get('/api/me', auth, (req, res) => {
  res.json({ id: req.user.id, username: req.user.username, role: req.user.role });
});

app.post('/api/me/password', auth, ah(async (req, res) => {
  const b = req.body || {};
  const r = await pool.query('SELECT password_hash FROM users WHERE id=$1', [req.user.id]);
  if (!(await bcrypt.compare(String(b.old || ''), r.rows[0].password_hash))) throw new HttpError(400, 'كلمة المرور الحالية غير صحيحة');
  const np = String(b.new || '');
  if (np.length < 6) throw new HttpError(400, 'كلمة المرور الجديدة قصيرة (6 أحرف على الأقل)');
  await pool.query('UPDATE users SET password_hash=$1 WHERE id=$2', [await bcrypt.hash(np, 10), req.user.id]);
  res.json({ ok: true });
}));

// ---------- helpers (v2) ----------
const DAYC = (c) => `(${c} AT TIME ZONE '${TZ}')::date`;
const TODAY_SQL = `(now() AT TIME ZONE '${TZ}')::date`;
const EFF = `(CASE WHEN p.promo_price IS NOT NULL AND p.promo_price > 0 AND (p.promo_until IS NULL OR p.promo_until >= ${TODAY_SQL}) THEN p.promo_price ELSE p.price END)`;
const METHODS = ['cash', 'zain', 'card', 'credit'];

function dateOrNull(v, label) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v)) || isNaN(Date.parse(v))) throw new HttpError(400, (label || 'التاريخ') + ' غير صالح');
  return String(v);
}
function nonnegNum(v, label, def) {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1e9) throw new HttpError(400, label + ' غير صالح');
  return Math.round(n * 100) / 100;
}
const SETTING_DEFAULTS = { shop_phone: '', shop_address: '', receipt_footer: 'شكراً لزيارتكم', expiry_days: '60', usd_rate: '1500', staff_max_discount_pct: '10', shop_enabled: '1', shop_banner: '', pay_zain_number: '', shop_note: '' };
async function loadSettings() {
  const r = await pool.query('SELECT key, value FROM settings');
  const o = Object.assign({}, SETTING_DEFAULTS);
  r.rows.forEach((x) => { o[x.key] = x.value; });
  return o;
}
async function getRate() {
  const s = await loadSettings();
  const n = Number(s.usd_rate);
  return Number.isFinite(n) && n > 0 ? n : 1500;
}
function ean13(body12) {
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(body12[i]) * (i % 2 ? 3 : 1);
  return body12 + String((10 - (sum % 10)) % 10);
}

// ---------- settings ----------
app.get('/api/settings', auth, ah(async (req, res) => {
  const s = await loadSettings();
  delete s.vapid_private;
  if (req.user.role !== 'admin') { delete s.usd_rate; delete s.pay_zain_number; }
  res.json(s);
}));

app.put('/api/settings', auth, adminOnly, ah(async (req, res) => {
  const b = req.body || {};
  const out = {};
  if (b.shop_phone !== undefined) out.shop_phone = String(b.shop_phone).trim().slice(0, 40);
  if (b.shop_address !== undefined) out.shop_address = String(b.shop_address).trim().slice(0, 200);
  if (b.receipt_footer !== undefined) out.receipt_footer = String(b.receipt_footer).trim().slice(0, 120);
  if (b.expiry_days !== undefined) out.expiry_days = String(nonneg(b.expiry_days, 'أيام تنبيه الصلاحية', 60) > 730 ? 730 : nonneg(b.expiry_days, 'أيام تنبيه الصلاحية', 60));
  if (b.staff_max_discount_pct !== undefined) {
    const n = Number(b.staff_max_discount_pct);
    if (!Number.isFinite(n) || n < 0 || n > 100) throw new HttpError(400, 'نسبة الخصم المسموحة للموظف غير صالحة');
    out.staff_max_discount_pct = String(Math.round(n * 10) / 10);
  }
  if (b.shop_enabled !== undefined) out.shop_enabled = b.shop_enabled ? '1' : '0';
  if (b.shop_banner !== undefined) out.shop_banner = String(b.shop_banner).trim().slice(0, 160);
  if (b.shop_note !== undefined) out.shop_note = String(b.shop_note).trim().slice(0, 300);
  if (b.pay_zain_number !== undefined) out.pay_zain_number = String(b.pay_zain_number).trim().slice(0, 40);
  if (b.usd_rate !== undefined) {
    const n = Number(b.usd_rate);
    if (!Number.isFinite(n) || n < 1 || n > 100000) throw new HttpError(400, 'سعر الصرف غير صالح');
    out.usd_rate = String(n);
  }
  for (const k of Object.keys(out)) {
    await pool.query('INSERT INTO settings(key, value) VALUES($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [k, out[k]]);
  }
  await audit(pool, req.user.username, 'تعديل الإعدادات', Object.keys(out).join('، '));
  res.json({ ok: true });
}));

app.post('/api/settings/recalc-cost', auth, adminOnly, ah(async (req, res) => {
  const rate = await getRate();
  const r = await pool.query('UPDATE products SET cost = ROUND(cost_usd * $1)::int, updated_at = now() WHERE cost_usd > 0 RETURNING id', [rate]);
  await audit(pool, req.user.username, 'تحديث تكلفة المواد بسعر الصرف', 'السعر ' + rate + ' - ' + r.rowCount + ' مادة');
  res.json({ updated: r.rowCount, rate });
}));

// ---------- products ----------
const PRODUCT_SELECT = `SELECT p.id, p.barcode, p.name, p.category, p.price, p.cost, p.qty, p.low_threshold,
  (p.photo IS NOT NULL) AS has_photo,
  FLOOR(EXTRACT(EPOCH FROM p.updated_at))::int AS v,
  to_char(p.expiry, 'YYYY-MM-DD') AS expiry,
  p.cost_usd::float8 AS cost_usd,
  p.promo_price, to_char(p.promo_until, 'YYYY-MM-DD') AS promo_until, p.promo_label,
  p.wholesale_price, p.description, p.online,
  (SELECT COALESCE(json_agg(pp.id ORDER BY pp.pos, pp.id), '[]'::json) FROM product_photos pp WHERE pp.product_id = p.id) AS photo_ids,
  ${EFF} AS eff_price,
  COALESCE(t.q, 0)::int AS sold_today, COALESCE(w.q7, 0)::int AS sold_7, COALESCE(w.q30, 0)::int AS sold_30
  FROM products p
  LEFT JOIN (
    SELECT si.product_id, SUM(si.qty)::int AS q
    FROM sale_items si JOIN sales s ON s.id = si.sale_id
    WHERE s.voided = false AND s.created_at >= (date_trunc('day', now() AT TIME ZONE '${TZ}') AT TIME ZONE '${TZ}')
    GROUP BY si.product_id
  ) t ON t.product_id = p.id
  LEFT JOIN (
    SELECT si.product_id,
      SUM(si.qty) FILTER (WHERE s.created_at >= now() - interval '7 days')::int AS q7,
      SUM(si.qty)::int AS q30
    FROM sale_items si JOIN sales s ON s.id = si.sale_id
    WHERE s.voided = false AND s.created_at >= now() - interval '30 days'
    GROUP BY si.product_id
  ) w ON w.product_id = p.id`;

function hideAdminFields(p, role) {
  if (p && role !== 'admin') { delete p.cost; delete p.cost_usd; }
  return p;
}
async function getProduct(id, role) {
  const r = await pool.query(PRODUCT_SELECT + ' WHERE p.id=$1', [id]);
  return hideAdminFields(r.rows[0], role);
}

app.get('/api/products', auth, ah(async (req, res) => {
  const r = await pool.query(PRODUCT_SELECT + ' ORDER BY p.name');
  res.json(r.rows.map((p) => hideAdminFields(p, req.user.role)));
}));

app.get('/api/barcode/new', auth, ah(async (req, res) => {
  for (let i = 0; i < 20; i++) {
    const n = (await pool.query("SELECT nextval('barcode_seq')::bigint AS n")).rows[0].n;
    const code = ean13('200' + String(n).padStart(9, '0'));
    const ex = await pool.query('SELECT 1 FROM products WHERE barcode=$1', [code]);
    if (!ex.rows.length) return res.json({ barcode: code });
  }
  throw new HttpError(500, 'تعذر توليد باركود');
}));

async function addExtraPhotos(exec, productId, list) {
  if (!Array.isArray(list) || !list.length) return;
  const cur = (await exec.query('SELECT COUNT(*)::int AS n, COALESCE(MAX(pos),0)::int AS m FROM product_photos WHERE product_id=$1', [productId])).rows[0];
  if (cur.n + list.length > 4) throw new HttpError(400, 'الحد الأقصى 4 صور إضافية للمادة');
  let pos = cur.m;
  for (const ph of list) {
    const clean = cleanPhoto(ph);
    if (!clean) continue;
    await exec.query('INSERT INTO product_photos(product_id, photo, pos) VALUES($1,$2,$3)', [productId, clean, ++pos]);
  }
}
function optPrice(v, label) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  return nonneg(v, label);
}

app.post('/api/products', auth, ah(async (req, res) => {
  const b = req.body || {};
  const isAdmin = req.user.role === 'admin';
  const barcode = String(b.barcode || '').trim();
  const name = String(b.name || '').trim();
  if (!barcode || barcode.length > 64) throw new HttpError(400, 'الباركود غير صالح');
  if (!name || name.length > 200) throw new HttpError(400, 'اكتب اسم المادة');
  const category = String(b.category || '').trim().slice(0, 80);
  const price = nonneg(b.price, 'السعر');
  const qty = nonneg(b.qty, 'الكمية', 0);
  const thr = nonneg(b.low_threshold, 'حد التنبيه', 3);
  const rate = await getRate();
  let cost = isAdmin ? nonneg(b.cost, 'سعر الشراء', 0) : 0;
  const costUsd = isAdmin ? nonnegNum(b.cost_usd, 'سعر الشراء بالدولار', 0) : 0;
  if (costUsd > 0) cost = Math.round(costUsd * rate);
  const photo = cleanPhoto(b.photo);
  const expiry = dateOrNull(b.expiry, 'تاريخ الصلاحية');
  const description = String(b.description || '').trim().slice(0, 1500);
  let promoPrice = null, promoUntil = null, wholesale = null, promoLabel = '', online = true;
  if (isAdmin) {
    if (b.promo_price !== undefined && b.promo_price !== '' && b.promo_price !== null) {
      promoPrice = nonneg(b.promo_price, 'سعر العرض');
      promoUntil = dateOrNull(b.promo_until, 'تاريخ انتهاء العرض') || null;
    }
    const w = optPrice(b.wholesale_price, 'سعر الجملة');
    wholesale = w === undefined ? null : w;
    promoLabel = String(b.promo_label || '').trim().slice(0, 60);
    online = b.online !== false;
  }
  const client = await pool.connect();
  let newId;
  try {
    await client.query('BEGIN');
    try {
      const r = await client.query(
        `INSERT INTO products(barcode,name,category,price,cost,cost_usd,qty,low_threshold,photo,expiry,promo_price,promo_until,
           wholesale_price,description,promo_label,online)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
        [barcode, name, category, price, cost, costUsd, qty, thr, photo === undefined ? null : photo, expiry || null, promoPrice, promoUntil,
          wholesale, description, promoLabel, online]);
      newId = r.rows[0].id;
    } catch (e) {
      if (e.code === '23505') throw new HttpError(409, 'هذا الباركود مسجّل مسبقاً');
      throw e;
    }
    await addExtraPhotos(client, newId, b.extra_photos_add);
    await audit(client, req.user.username, 'إضافة مادة', name + ' (' + barcode + ') السعر ' + price + ' الكمية ' + qty);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  res.status(201).json(await getProduct(newId, req.user.role));
}));

app.put('/api/products/:id', auth, ah(async (req, res) => {
  const id = toInt(req.params.id, 0);
  const b = req.body || {};
  const isAdmin = req.user.role === 'admin';
  const rate = await getRate();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = (await client.query(
      "SELECT *, to_char(expiry,'YYYY-MM-DD') AS expiry_s, to_char(promo_until,'YYYY-MM-DD') AS promo_until_s FROM products WHERE id=$1 FOR UPDATE", [id])).rows[0];
    if (!cur) throw new HttpError(404, 'المادة غير موجودة');
    const name = b.name !== undefined ? String(b.name).trim() : cur.name;
    if (!name || name.length > 200) throw new HttpError(400, 'اكتب اسم المادة');
    const category = b.category !== undefined ? String(b.category).trim().slice(0, 80) : cur.category;
    const price = b.price !== undefined ? nonneg(b.price, 'السعر') : cur.price;
    const qty = b.qty !== undefined ? nonneg(b.qty, 'الكمية') : cur.qty;
    const thr = b.low_threshold !== undefined ? nonneg(b.low_threshold, 'حد التنبيه', 3) : cur.low_threshold;
    const description = b.description !== undefined ? String(b.description).trim().slice(0, 1500) : cur.description;
    let cost = cur.cost;
    let costUsd = Number(cur.cost_usd);
    let wholesale = cur.wholesale_price, promoLabel = cur.promo_label, online = cur.online;
    if (isAdmin) {
      if (b.cost !== undefined) cost = nonneg(b.cost, 'سعر الشراء', 0);
      if (b.cost_usd !== undefined) costUsd = nonnegNum(b.cost_usd, 'سعر الشراء بالدولار', 0);
      if (costUsd > 0) cost = Math.round(costUsd * rate);
      const w = optPrice(b.wholesale_price, 'سعر الجملة');
      if (w !== undefined) wholesale = w;
      if (b.promo_label !== undefined) promoLabel = String(b.promo_label).trim().slice(0, 60);
      if (b.online !== undefined) online = !!b.online;
    }
    const ph = cleanPhoto(b.photo);
    const photo = ph === undefined ? cur.photo : ph;
    const ex = dateOrNull(b.expiry, 'تاريخ الصلاحية');
    const expiry = ex === undefined ? cur.expiry_s : ex;
    let promoPrice = cur.promo_price, promoUntil = cur.promo_until_s;
    if (isAdmin && b.promo_price !== undefined) {
      if (b.promo_price === '' || b.promo_price === null) { promoPrice = null; promoUntil = null; }
      else {
        promoPrice = nonneg(b.promo_price, 'سعر العرض');
        const pu = dateOrNull(b.promo_until, 'تاريخ انتهاء العرض');
        promoUntil = pu === undefined ? cur.promo_until_s : pu;
      }
    }
    await client.query(
      `UPDATE products SET name=$1, category=$2, price=$3, cost=$4, cost_usd=$5, qty=$6, low_threshold=$7, photo=$8,
         expiry=$9, promo_price=$10, promo_until=$11, wholesale_price=$12, description=$13, promo_label=$14, online=$15, updated_at=now() WHERE id=$16`,
      [name, category, price, cost, costUsd, qty, thr, photo, expiry || null, promoPrice, promoUntil || null, wholesale, description, promoLabel, online, id]);
    if (Array.isArray(b.extra_photos_remove) && b.extra_photos_remove.length) {
      await client.query('DELETE FROM product_photos WHERE product_id=$1 AND id = ANY($2::int[])',
        [id, b.extra_photos_remove.map((x) => toInt(x, 0))]);
    }
    await addExtraPhotos(client, id, b.extra_photos_add);
    const ch = [];
    if (price !== cur.price) ch.push('السعر ' + cur.price + ' ← ' + price);
    if (qty !== cur.qty) ch.push('الكمية ' + cur.qty + ' ← ' + qty);
    if (name !== cur.name) ch.push('الاسم ' + cur.name + ' ← ' + name);
    if (cost !== cur.cost) ch.push('سعر الشراء ' + cur.cost + ' ← ' + cost);
    if ((wholesale || null) !== (cur.wholesale_price || null)) ch.push('سعر الجملة ' + (cur.wholesale_price || '-') + ' ← ' + (wholesale || '-'));
    if ((expiry || null) !== (cur.expiry_s || null)) ch.push('الصلاحية ' + (cur.expiry_s || '-') + ' ← ' + (expiry || '-'));
    if ((promoPrice || null) !== (cur.promo_price || null)) ch.push('سعر العرض ' + (cur.promo_price || '-') + ' ← ' + (promoPrice || '-'));
    if (online !== cur.online) ch.push(online ? 'إظهار بالمتجر' : 'إخفاء من المتجر');
    if (ph !== undefined) ch.push(ph === null ? 'حذف الصورة' : 'تغيير الصورة');
    if (ch.length) await audit(client, req.user.username, 'تعديل مادة', name + ' (' + cur.barcode + '): ' + ch.join('، '));
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  res.json(await getProduct(id, req.user.role));
}));

app.delete('/api/products/:id', auth, adminOnly, ah(async (req, res) => {
  const id = toInt(req.params.id, 0);
  const r = await pool.query('DELETE FROM products WHERE id=$1 RETURNING name, barcode', [id]);
  if (!r.rows[0]) throw new HttpError(404, 'المادة غير موجودة');
  await audit(pool, req.user.username, 'حذف مادة', r.rows[0].name + ' (' + r.rows[0].barcode + ')');
  res.json({ ok: true });
}));

// ---------- bulk import (admin) ----------
app.post('/api/products/import', auth, adminOnly, ah(async (req, res) => {
  const b = req.body || {};
  const rows = Array.isArray(b.rows) ? b.rows : [];
  if (!rows.length) throw new HttpError(400, 'الملف فارغ');
  if (rows.length > 3000) throw new HttpError(400, 'الحد الأقصى 3000 مادة بالمرة الواحدة');
  const addMode = b.mode === 'add';
  const rate = await getRate();
  let added = 0, updated = 0;
  const errors = [];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i] || {};
      await client.query('SAVEPOINT row_sp');
      try {
        const barcode = String(r.barcode == null ? '' : r.barcode).trim();
        const name = String(r.name == null ? '' : r.name).trim();
        if (!barcode || barcode.length > 64) throw new Error('باركود غير صالح');
        if (!name || name.length > 200) throw new Error('الاسم ناقص');
        const price = nonneg(r.price, 'السعر');
        const qty = nonneg(r.qty, 'الكمية', 0);
        let cost = nonneg(r.cost, 'سعر الشراء', 0);
        const costUsd = nonnegNum(r.cost_usd, 'سعر الشراء بالدولار', 0);
        if (costUsd > 0) cost = Math.round(costUsd * rate);
        const category = String(r.category == null ? '' : r.category).trim().slice(0, 80);
        const expiry = dateOrNull(r.expiry, 'تاريخ الصلاحية') || null;
        const q = await client.query(
          `INSERT INTO products(barcode,name,category,price,cost,cost_usd,qty,expiry)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (barcode) DO UPDATE SET
             name = EXCLUDED.name,
             price = EXCLUDED.price,
             category = CASE WHEN EXCLUDED.category <> '' THEN EXCLUDED.category ELSE products.category END,
             cost = CASE WHEN EXCLUDED.cost > 0 THEN EXCLUDED.cost ELSE products.cost END,
             cost_usd = CASE WHEN EXCLUDED.cost_usd > 0 THEN EXCLUDED.cost_usd ELSE products.cost_usd END,
             qty = CASE WHEN $9::boolean THEN products.qty + EXCLUDED.qty ELSE EXCLUDED.qty END,
             expiry = COALESCE(EXCLUDED.expiry, products.expiry),
             updated_at = now()
           RETURNING (xmax = 0) AS inserted`,
          [barcode, name, category, price, cost, costUsd, qty, expiry, addMode]);
        await client.query('RELEASE SAVEPOINT row_sp');
        if (q.rows[0].inserted) added++; else updated++;
      } catch (e) {
        await client.query('ROLLBACK TO SAVEPOINT row_sp');
        await client.query('RELEASE SAVEPOINT row_sp');
        if (errors.length < 20) errors.push('سطر ' + (i + 2) + ': ' + (e.message || 'خطأ'));
      }
    }
    await audit(client, req.user.username, 'استيراد مواد', 'جديد ' + added + '، محدّث ' + updated + '، متجاهل ' + (rows.length - added - updated));
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  res.json({ added, updated, skipped: rows.length - added - updated, errors });
}));

// ---------- customers ----------
const CUSTOMER_SELECT = `SELECT c.id, c.name, c.phone, c.note,
  (COALESCE((SELECT SUM(s.total - s.paid) FROM sales s WHERE s.customer_id = c.id AND s.voided = false), 0)
   - COALESCE((SELECT SUM(cp.amount) FROM customer_payments cp WHERE cp.customer_id = c.id), 0)
   - COALESCE((SELECT SUM(r.debt_offset) FROM returns r JOIN sales s2 ON s2.id = r.sale_id WHERE s2.customer_id = c.id AND s2.voided = false), 0))::float8 AS balance,
  COALESCE((SELECT SUM(ie.amount - ie.paid_amount) FROM installment_entries ie WHERE ie.customer_id = c.id AND ie.paid_amount < ie.amount AND ie.due < ${TODAY_SQL}), 0)::float8 AS overdue
  FROM customers c`;

app.get('/api/customers', auth, ah(async (req, res) => {
  const r = await pool.query(CUSTOMER_SELECT + ' ORDER BY c.name');
  res.json(r.rows);
}));

app.post('/api/customers', auth, ah(async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim().slice(0, 100);
  if (!name) throw new HttpError(400, 'اكتب اسم الزبونة');
  const phone = String(b.phone || '').trim().slice(0, 30);
  const note = String(b.note || '').trim().slice(0, 300);
  const r = await pool.query('INSERT INTO customers(name, phone, note) VALUES($1,$2,$3) RETURNING id', [name, phone, note]);
  await audit(pool, req.user.username, 'إضافة زبونة', name);
  const c = await pool.query(CUSTOMER_SELECT + ' WHERE c.id=$1', [r.rows[0].id]);
  res.status(201).json(c.rows[0]);
}));

app.put('/api/customers/:id', auth, ah(async (req, res) => {
  const id = toInt(req.params.id, 0);
  const b = req.body || {};
  const cur = (await pool.query('SELECT * FROM customers WHERE id=$1', [id])).rows[0];
  if (!cur) throw new HttpError(404, 'الزبونة غير موجودة');
  const name = b.name !== undefined ? String(b.name).trim().slice(0, 100) : cur.name;
  if (!name) throw new HttpError(400, 'اكتب اسم الزبونة');
  const phone = b.phone !== undefined ? String(b.phone).trim().slice(0, 30) : cur.phone;
  const note = b.note !== undefined ? String(b.note).trim().slice(0, 300) : cur.note;
  await pool.query('UPDATE customers SET name=$1, phone=$2, note=$3 WHERE id=$4', [name, phone, note, id]);
  const c = await pool.query(CUSTOMER_SELECT + ' WHERE c.id=$1', [id]);
  res.json(c.rows[0]);
}));

app.delete('/api/customers/:id', auth, adminOnly, ah(async (req, res) => {
  const id = toInt(req.params.id, 0);
  const c = (await pool.query(CUSTOMER_SELECT + ' WHERE c.id=$1', [id])).rows[0];
  if (!c) throw new HttpError(404, 'الزبونة غير موجودة');
  if (Math.abs(c.balance) > 0) throw new HttpError(409, 'لا يمكن حذف زبونة عليها رصيد (دين) غير مسوّى');
  await pool.query('DELETE FROM customers WHERE id=$1', [id]);
  await audit(pool, req.user.username, 'حذف زبونة', c.name);
  res.json({ ok: true });
}));

app.get('/api/customers/:id/history', auth, ah(async (req, res) => {
  const id = toInt(req.params.id, 0);
  const c = (await pool.query(CUSTOMER_SELECT + ' WHERE c.id=$1', [id])).rows[0];
  if (!c) throw new HttpError(404, 'الزبونة غير موجودة');
  const sales = await pool.query(
    'SELECT id, created_at, total, paid, method, voided FROM sales WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 50', [id]);
  const pays = await pool.query(
    'SELECT id, ts, amount, method, username, note FROM customer_payments WHERE customer_id=$1 ORDER BY ts DESC LIMIT 50', [id]);
  const entries = await pool.query(
    "SELECT id, sale_id, to_char(due,'YYYY-MM-DD') AS due, amount, paid_amount FROM installment_entries WHERE customer_id=$1 ORDER BY due, id", [id]);
  res.json({ customer: c, sales: sales.rows, payments: pays.rows, entries: entries.rows });
}));

app.post('/api/customers/:id/payments', auth, ah(async (req, res) => {
  const id = toInt(req.params.id, 0);
  const b = req.body || {};
  const c = (await pool.query('SELECT name FROM customers WHERE id=$1', [id])).rows[0];
  if (!c) throw new HttpError(404, 'الزبونة غير موجودة');
  const amount = nonneg(b.amount, 'المبلغ');
  if (amount <= 0) throw new HttpError(400, 'اكتب مبلغ الدفعة');
  const method = ['cash', 'zain', 'card'].includes(b.method) ? b.method : 'cash';
  const note = String(b.note || '').trim().slice(0, 200);
  const pc = await pool.connect();
  try {
    await pc.query('BEGIN');
    await pc.query('INSERT INTO customer_payments(customer_id, amount, method, username, note) VALUES($1,$2,$3,$4,$5)',
      [id, amount, method, req.user.username, note]);
    await allocateEntries(pc, id, amount);
    await pc.query('COMMIT');
  } catch (e) {
    await pc.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    pc.release();
  }
  await audit(pool, req.user.username, 'تسديد دفعة', c.name + ' - ' + amount);
  const out = (await pool.query(CUSTOMER_SELECT + ' WHERE c.id=$1', [id])).rows[0];
  res.status(201).json(out);
}));

// ---------- sales ----------
async function saleReceipt(id) {
  const s = (await pool.query(
    `SELECT s.id, s.created_at, s.username AS seller, s.subtotal, s.discount, s.total, s.method, s.paid, s.tier, s.customer_id, s.channel,
            COALESCE(c.name,'') AS customer_name, s.voided
     FROM sales s LEFT JOIN customers c ON c.id = s.customer_id WHERE s.id=$1`, [id])).rows[0];
  if (!s) return null;
  const items = (await pool.query('SELECT id, name, price, qty, returned_qty FROM sale_items WHERE sale_id=$1 ORDER BY id', [id])).rows;
  const entries = (await pool.query("SELECT to_char(due,'YYYY-MM-DD') AS due, amount FROM installment_entries WHERE sale_id=$1 ORDER BY due, id", [id])).rows;
  return Object.assign({}, s, { remaining: s.total - s.paid, items, installments: entries });
}

app.post('/api/sales', auth, ah(async (req, res) => {
  const b = req.body || {};
  const clientRef = b.client_ref ? String(b.client_ref).slice(0, 64) : null;
  if (clientRef) {
    const ex = (await pool.query('SELECT id FROM sales WHERE client_ref=$1', [clientRef])).rows[0];
    if (ex) return res.status(200).json(await saleReceipt(ex.id));
  }
  const tier = b.tier === 'wholesale' ? 'wholesale' : 'retail';
  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length || items.length > 200) throw new HttpError(400, 'السلة فارغة');
  const method = METHODS.includes(b.method) ? b.method : 'cash';
  const customerId = b.customer_id ? toInt(b.customer_id, 0) : null;
  if (method === 'credit' && !customerId) throw new HttpError(400, 'اختر الزبونة للبيع بالآجل');
  const want = new Map();
  for (const it of items) {
    const id = toInt(it && it.id, 0);
    const q = toInt(it && it.qty, 0);
    if (id <= 0 || q <= 0 || q > 100000) throw new HttpError(400, 'بيانات غير صالحة');
    want.set(id, (want.get(id) || 0) + q);
  }
  const ids = [...want.keys()].sort((a, c) => a - c);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let customerName = '';
    if (customerId) {
      const cr = await client.query('SELECT name FROM customers WHERE id=$1', [customerId]);
      if (!cr.rows[0]) throw new HttpError(400, 'الزبونة غير موجودة');
      customerName = cr.rows[0].name;
    }
    const pr = await client.query(
      `SELECT p.id, p.barcode, p.name, ${EFF} AS price, p.wholesale_price, p.cost, p.qty
       FROM products p WHERE p.id = ANY($1::int[]) ORDER BY p.id FOR UPDATE OF p`, [ids]);
    if (pr.rows.length !== ids.length) throw new HttpError(400, 'إحدى المواد لم تعد موجودة، حدّث الصفحة');
    let subtotal = 0;
    const lines = pr.rows.map((p) => {
      const q = want.get(p.id);
      const price = (tier === 'wholesale' && p.wholesale_price > 0) ? p.wholesale_price : p.price;
      subtotal += price * q;
      return { id: p.id, barcode: p.barcode, name: p.name, price, cost: p.cost, qty: q };
    });
    let discount = nonneg(b.discount, 'الخصم', 0);
    if (discount > subtotal) discount = subtotal;
    let approvedBy = '';
    if (req.user.role !== 'admin' && discount > 0) {
      const mp = Number((await loadSettings()).staff_max_discount_pct);
      const maxPct = Number.isFinite(mp) ? mp : 10;
      if (discount > Math.floor(subtotal * maxPct / 100)) {
        approvedBy = await requireApproval(req, 'الخصم أكبر من المسموح للموظف (' + maxPct + '%) ويحتاج موافقة المشرف');
      }
    }
    const total = subtotal - discount;
    let paid = total;
    if (method === 'credit') {
      paid = nonneg(b.paid, 'المبلغ المدفوع', 0);
      if (paid > total) paid = total;
    }
    const s = await client.query(
      'INSERT INTO sales(user_id, username, subtotal, discount, total, customer_id, method, paid, client_ref, tier) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id, created_at',
      [req.user.id, req.user.username, subtotal, discount, total, customerId, method, paid, clientRef, tier]);
    const sid = s.rows[0].id;
    const inst = b.installments && typeof b.installments === 'object' ? b.installments : null;
    let schedule = [];
    if (inst) {
      if (method !== 'credit' || !customerId) throw new HttpError(400, 'التقسيط يحتاج اختيار زبونة وطريقة الدفع آجل');
      const months = Math.min(Math.max(toInt(inst.months, 0), 1), 36);
      const remaining = total - paid;
      if (remaining <= 0) throw new HttpError(400, 'لا يوجد مبلغ متبقي للتقسيط');
      const first = dateOrNull(inst.first_due, 'تاريخ أول قسط') || addMonths(todayBaghdad(), 1);
      const each = Math.floor(remaining / months);
      for (let i = 0; i < months; i++) {
        const due = addMonths(first, i);
        const amount = i === months - 1 ? remaining - each * (months - 1) : each;
        await client.query('INSERT INTO installment_entries(sale_id, customer_id, due, amount) VALUES($1,$2,$3,$4)', [sid, customerId, due, amount]);
        schedule.push({ due, amount });
      }
    }
    if (approvedBy) await audit(client, req.user.username, 'موافقة مشرف على خصم', 'وصل ' + sid + ' خصم ' + discount + ' - وافق ' + approvedBy);
    for (const l of lines) {
      await client.query('INSERT INTO sale_items(sale_id, product_id, barcode, name, price, cost, qty) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [sid, l.id, l.barcode, l.name, l.price, l.cost, l.qty]);
      await client.query('UPDATE products SET qty = GREATEST(qty - $1, 0), updated_at = now() WHERE id = $2', [l.qty, l.id]);
    }
    await client.query('COMMIT');
    res.status(201).json({
      id: sid, created_at: s.rows[0].created_at, seller: req.user.username,
      subtotal, discount, total, method, paid, remaining: total - paid,
      customer_id: customerId, customer_name: customerName, tier, installments: schedule,
      items: lines.map((l) => ({ name: l.name, price: l.price, qty: l.qty }))
    });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e.code === '23505' && clientRef) {
      const ex = (await pool.query('SELECT id FROM sales WHERE client_ref=$1', [clientRef])).rows[0];
      if (ex) return res.status(200).json(await saleReceipt(ex.id));
    }
    throw e;
  } finally {
    client.release();
  }
}));

app.delete('/api/sales/:id', auth, ah(async (req, res) => {
  const approver = await requireApproval(req, 'إلغاء الوصل يحتاج موافقة المشرف');
  const id = toInt(req.params.id, 0);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const s = (await client.query('SELECT id, voided, total FROM sales WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!s) throw new HttpError(404, 'الوصل غير موجود');
    if (s.voided) throw new HttpError(409, 'الوصل ملغي مسبقاً');
    const rc = await client.query('SELECT 1 FROM returns WHERE sale_id=$1 LIMIT 1', [id]);
    if (rc.rows.length) throw new HttpError(409, 'هذا الوصل فيه مرتجعات ولا يمكن إلغاؤه');
    await client.query('UPDATE sales SET voided = true WHERE id=$1', [id]);
    await client.query('DELETE FROM installment_entries WHERE sale_id=$1', [id]);
    const items = (await client.query('SELECT product_id, qty FROM sale_items WHERE sale_id=$1', [id])).rows;
    for (const it of items) {
      if (it.product_id) await client.query('UPDATE products SET qty = qty + $1, updated_at = now() WHERE id=$2', [it.qty, it.product_id]);
    }
    await audit(client, req.user.username, 'إلغاء وصل', 'وصل رقم ' + id + ' بمبلغ ' + s.total + ' (أُرجعت الكميات للمخزن)' + (approver !== req.user.username ? ' - وافق ' + approver : ''));
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  res.json({ ok: true });
}));

app.post('/api/sales/:id/return', auth, ah(async (req, res) => {
  const approver = await requireApproval(req, 'المرتجع يحتاج موافقة المشرف');
  const id = toInt(req.params.id, 0);
  const b = req.body || {};
  const list = Array.isArray(b.items) ? b.items : [];
  if (!list.length) throw new HttpError(400, 'اختر المواد المرجعة');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const s = (await client.query('SELECT * FROM sales WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!s) throw new HttpError(404, 'الوصل غير موجود');
    if (s.voided) throw new HttpError(409, 'الوصل ملغي');
    const sis = (await client.query('SELECT * FROM sale_items WHERE sale_id=$1 FOR UPDATE', [id])).rows;
    const byId = new Map(sis.map((x) => [x.id, x]));
    const ratio = s.subtotal > 0 ? s.total / s.subtotal : 1;
    let refund = 0;
    const picked = [];
    for (const it of list) {
      const si = byId.get(toInt(it && it.sale_item_id, 0));
      const q = toInt(it && it.qty, 0);
      if (!si || q <= 0) continue;
      if (q > si.qty - si.returned_qty) throw new HttpError(400, 'كمية الإرجاع أكبر من المباع: ' + si.name);
      refund += Math.round(si.price * q * ratio);
      picked.push({ si, q });
    }
    if (!picked.length) throw new HttpError(400, 'لا توجد مواد صالحة للإرجاع');
    let offset = 0;
    if (s.customer_id) {
      const prev = (await client.query('SELECT COALESCE(SUM(debt_offset),0)::int AS o FROM returns WHERE sale_id=$1', [id])).rows[0].o;
      const outstanding = Math.max(s.total - s.paid - prev, 0);
      offset = Math.min(outstanding, refund);
    }
    if (offset > 0) await allocateEntries(client, s.customer_id, offset, id);
    const note = String(b.note || '').trim().slice(0, 200);
    const rr = await client.query('INSERT INTO returns(sale_id, username, refund, debt_offset, note) VALUES($1,$2,$3,$4,$5) RETURNING id',
      [id, req.user.username, refund, offset, note]);
    for (const { si, q } of picked) {
      await client.query('INSERT INTO return_items(return_id, sale_item_id, product_id, name, qty, price, cost) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [rr.rows[0].id, si.id, si.product_id, si.name, q, si.price, si.cost]);
      await client.query('UPDATE sale_items SET returned_qty = returned_qty + $1 WHERE id=$2', [q, si.id]);
      if (si.product_id) await client.query('UPDATE products SET qty = qty + $1, updated_at = now() WHERE id=$2', [q, si.product_id]);
    }
    await audit(client, req.user.username, 'مرتجع', 'وصل رقم ' + id + ' - مبلغ الإرجاع ' + refund + (offset ? ' (خُصم من الدين ' + offset + ')' : '') + (approver !== req.user.username ? ' - وافق ' + approver : ''));
    await client.query('COMMIT');
    res.json({ refund, debt_offset: offset, cash_refund: refund - offset });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}));

// ---------- expenses (admin) ----------
app.get('/api/expenses', auth, adminOnly, ah(async (req, res) => {
  const from = req.query.from ? checkDate(req.query.from) : null;
  const to = req.query.to ? checkDate(req.query.to) : null;
  const r = await pool.query(
    `SELECT id, to_char(day,'YYYY-MM-DD') AS day, category, amount, note, from_cash, username
     FROM expenses WHERE ($1::date IS NULL OR day >= $1::date) AND ($2::date IS NULL OR day <= $2::date)
     ORDER BY day DESC, id DESC LIMIT 500`, [from, to]);
  res.json(r.rows);
}));

app.post('/api/expenses', auth, adminOnly, ah(async (req, res) => {
  const b = req.body || {};
  const amount = nonneg(b.amount, 'المبلغ');
  if (amount <= 0) throw new HttpError(400, 'اكتب المبلغ');
  const category = String(b.category || '').trim().slice(0, 60) || 'أخرى';
  const day = dateOrNull(b.day, 'التاريخ') || new Date().toLocaleDateString('en-CA', { timeZone: TZ });
  const note = String(b.note || '').trim().slice(0, 200);
  await pool.query('INSERT INTO expenses(day, category, amount, note, from_cash, username) VALUES($1,$2,$3,$4,$5,$6)',
    [day, category, amount, note, b.from_cash !== false, req.user.username]);
  await audit(pool, req.user.username, 'إضافة مصروف', category + ' - ' + amount);
  res.status(201).json({ ok: true });
}));

app.delete('/api/expenses/:id', auth, adminOnly, ah(async (req, res) => {
  const id = toInt(req.params.id, 0);
  const r = await pool.query('DELETE FROM expenses WHERE id=$1 RETURNING category, amount', [id]);
  if (!r.rows[0]) throw new HttpError(404, 'غير موجود');
  await audit(pool, req.user.username, 'حذف مصروف', r.rows[0].category + ' - ' + r.rows[0].amount);
  res.json({ ok: true });
}));

// ---------- purchases / receiving goods (admin) ----------
app.get('/api/purchases', auth, adminOnly, ah(async (req, res) => {
  const pr = await pool.query('SELECT id, ts, username, supplier, total, paid, note FROM purchases ORDER BY id DESC LIMIT 60');
  const ids = pr.rows.map((p) => p.id);
  const items = ids.length
    ? (await pool.query("SELECT purchase_id, name, qty, cost, to_char(expiry,'YYYY-MM-DD') AS expiry FROM purchase_items WHERE purchase_id = ANY($1::int[]) ORDER BY id", [ids])).rows
    : [];
  const by = new Map();
  items.forEach((i) => { if (!by.has(i.purchase_id)) by.set(i.purchase_id, []); by.get(i.purchase_id).push(i); });
  const sup = await pool.query("SELECT DISTINCT supplier FROM purchases WHERE supplier <> '' ORDER BY supplier LIMIT 200");
  res.json({
    purchases: pr.rows.map((p) => Object.assign({}, p, { items: by.get(p.id) || [] })),
    suppliers: sup.rows.map((x) => x.supplier)
  });
}));

app.post('/api/purchases', auth, adminOnly, ah(async (req, res) => {
  const b = req.body || {};
  const list = Array.isArray(b.items) ? b.items : [];
  if (!list.length || list.length > 300) throw new HttpError(400, 'أضف مواد للاستلام');
  const supplier = String(b.supplier || '').trim().slice(0, 100);
  const note = String(b.note || '').trim().slice(0, 200);
  const rate = await getRate();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const pu = await client.query('INSERT INTO purchases(username, supplier, note) VALUES($1,$2,$3) RETURNING id', [req.user.username, supplier, note]);
    const pid = pu.rows[0].id;
    let total = 0;
    const done = [];
    for (const it of list) {
      const id = toInt(it && it.id, 0);
      const qty = nonneg(it && it.qty, 'الكمية');
      if (id <= 0 || qty <= 0) throw new HttpError(400, 'بيانات مادة غير صالحة');
      const cur = (await client.query('SELECT * FROM products WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!cur) throw new HttpError(400, 'إحدى المواد غير موجودة');
      let cost = nonneg(it.cost, 'سعر الشراء', 0);
      const usd = nonnegNum(it.cost_usd, 'سعر الشراء بالدولار', 0);
      if (usd > 0) cost = Math.round(usd * rate);
      if (cost <= 0) cost = cur.cost;
      const exp = dateOrNull(it.expiry, 'تاريخ الصلاحية') || null;
      await client.query(
        `UPDATE products SET qty = qty + $1, cost = $2, cost_usd = CASE WHEN $3::numeric > 0 THEN $3::numeric ELSE cost_usd END,
           expiry = CASE WHEN $4::date IS NULL THEN expiry WHEN expiry IS NULL OR qty <= 0 THEN $4::date ELSE LEAST(expiry, $4::date) END,
           updated_at = now() WHERE id = $5`,
        [qty, cost, usd, exp, id]);
      await client.query('INSERT INTO purchase_items(purchase_id, product_id, barcode, name, qty, cost, expiry) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [pid, id, cur.barcode, cur.name, qty, cost, exp]);
      total += qty * cost;
      done.push(cur.name + ' ×' + qty);
    }
    const paidIn = (b.paid === undefined || b.paid === '' || b.paid === null) ? total : Math.min(nonneg(b.paid, 'المبلغ المدفوع'), total);
    await client.query('UPDATE purchases SET total=$1, paid=$3 WHERE id=$2', [total, pid, paidIn]);
    await audit(client, req.user.username, 'استلام بضاعة', (supplier ? supplier + ': ' : '') + done.join('، ').slice(0, 800));
    await client.query('COMMIT');
    res.status(201).json({ id: pid, total, paid: paidIn });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}));

// ---------- stocktake (admin) ----------
app.post('/api/stocktake', auth, adminOnly, ah(async (req, res) => {
  const list = Array.isArray(req.body && req.body.items) ? req.body.items : [];
  if (!list.length || list.length > 3000) throw new HttpError(400, 'لا توجد مواد للجرد');
  const client = await pool.connect();
  const diffs = [];
  try {
    await client.query('BEGIN');
    for (const it of list) {
      const id = toInt(it && it.id, 0);
      const counted = nonneg(it && it.counted, 'الكمية المعدودة');
      const cur = (await client.query('SELECT id, name, qty FROM products WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!cur) continue;
      if (cur.qty !== counted) {
        await client.query('UPDATE products SET qty=$1, updated_at=now() WHERE id=$2', [counted, id]);
        diffs.push({ name: cur.name, before: cur.qty, after: counted });
      }
    }
    await audit(client, req.user.username, 'جرد المخزن',
      list.length + ' مادة معدودة، فروقات: ' + (diffs.length ? diffs.map((d) => d.name + ' ' + d.before + '←' + d.after).join('، ').slice(0, 1500) : 'لا يوجد'));
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  res.json({ counted: list.length, changed: diffs.length, diffs });
}));

// ---------- cash close ----------
async function cashExpected(date) {
  const r = await pool.query(
    `SELECT
      (SELECT COALESCE(SUM(paid),0) FROM sales WHERE voided=false AND method IN ('cash','credit') AND ${DAYC('created_at')} = $1::date)::float8 AS sales_cash,
      (SELECT COALESCE(SUM(amount),0) FROM customer_payments WHERE method='cash' AND ${DAYC('ts')} = $1::date)::float8 AS pay_cash,
      (SELECT COALESCE(SUM(refund - debt_offset),0) FROM returns WHERE ${DAYC('ts')} = $1::date)::float8 AS refunds_cash,
      (SELECT COALESCE(SUM(amount),0) FROM expenses WHERE from_cash AND day = $1::date)::float8 AS exp_cash`, [date]);
  const x = r.rows[0];
  return Object.assign({}, x, { expected: x.sales_cash + x.pay_cash - x.refunds_cash - x.exp_cash });
}
function todayBaghdad() { return new Date().toLocaleDateString('en-CA', { timeZone: TZ }); }

app.get('/api/cash/today', auth, ah(async (req, res) => {
  const date = todayBaghdad();
  const closes = (await pool.query('SELECT id, ts, username, counted, expected, diff, note FROM cash_closes WHERE day=$1::date ORDER BY id DESC', [date])).rows;
  const out = { date, closes: closes.map((c) => (req.user.role === 'admin' ? c : { id: c.id, ts: c.ts, username: c.username })) };
  if (req.user.role === 'admin') out.detail = await cashExpected(date);
  res.json(out);
}));

app.post('/api/cash/close', auth, ah(async (req, res) => {
  const b = req.body || {};
  const counted = nonneg(b.counted, 'المبلغ الموجود بالصندوق');
  const note = String(b.note || '').trim().slice(0, 200);
  const date = todayBaghdad();
  const ex = await cashExpected(date);
  const expected = Math.round(ex.expected);
  const diff = counted - expected;
  await pool.query('INSERT INTO cash_closes(day, username, expected, counted, diff, note) VALUES($1,$2,$3,$4,$5,$6)',
    [date, req.user.username, expected, counted, diff, note]);
  await audit(pool, req.user.username, 'إغلاق الصندوق', 'الموجود ' + counted + ' والمتوقع ' + expected + ' والفرق ' + diff);
  if (req.user.role === 'admin') res.status(201).json({ ok: true, expected, counted, diff });
  else res.status(201).json({ ok: true });
}));

// ---------- reports (admin) ----------
app.get('/api/report/days', auth, adminOnly, ah(async (req, res) => {
  const n = Math.min(Math.max(toInt(req.query.n, 14), 1), 366);
  const r = await pool.query(
    `SELECT to_char(s.created_at AT TIME ZONE '${TZ}', 'YYYY-MM-DD') AS d,
            COALESCE(SUM(s.total), 0)::float8 AS total, COUNT(*)::int AS cnt
     FROM sales s
     WHERE s.voided = false AND s.created_at >= now() - make_interval(days => $1::int)
     GROUP BY 1 ORDER BY 1 DESC`, [n]);
  res.json(r.rows);
}));

app.get('/api/report/day', auth, adminOnly, ah(async (req, res) => {
  const date = checkDate(req.query.date);
  const sr = await pool.query(
    `SELECT s.id, s.created_at, s.username, s.subtotal, s.discount, s.total, s.voided, s.method, s.paid, s.customer_id,
            c.name AS customer_name
     FROM sales s LEFT JOIN customers c ON c.id = s.customer_id
     WHERE ${DAYC('s.created_at')} = $1::date ORDER BY s.created_at DESC`, [date]);
  const ir = await pool.query(
    `SELECT si.id, si.sale_id, si.barcode, si.name, si.price, si.cost, si.qty, si.returned_qty
     FROM sale_items si JOIN sales s ON s.id = si.sale_id
     WHERE ${DAYC('s.created_at')} = $1::date ORDER BY si.id`, [date]);
  const rr = await pool.query(
    `SELECT r.id, r.sale_id, r.ts, r.username, r.refund, r.debt_offset, r.note
     FROM returns r WHERE ${DAYC('r.ts')} = $1::date ORDER BY r.id DESC`, [date]);
  const rci = await pool.query(
    `SELECT COALESCE(SUM(ri.cost * ri.qty),0)::float8 AS c
     FROM return_items ri JOIN returns r ON r.id = ri.return_id WHERE ${DAYC('r.ts')} = $1::date`, [date]);
  const ex = await pool.query('SELECT COALESCE(SUM(amount),0)::float8 AS t FROM expenses WHERE day = $1::date', [date]);
  const closes = await pool.query('SELECT id, ts, username, expected, counted, diff, note FROM cash_closes WHERE day=$1::date ORDER BY id DESC', [date]);
  const cash = await cashExpected(date);
  const bySale = new Map();
  for (const it of ir.rows) {
    if (!bySale.has(it.sale_id)) bySale.set(it.sale_id, []);
    bySale.get(it.sale_id).push(it);
  }
  let total = 0, count = 0, pieces = 0, profit = 0;
  const prods = new Map();
  const methods = {};
  const sales = sr.rows.map((s) => {
    const its = bySale.get(s.id) || [];
    if (!s.voided) {
      total += s.total; count++;
      profit -= s.discount;
      methods[s.method] = (methods[s.method] || 0) + s.total;
      for (const it of its) {
        pieces += it.qty;
        profit += (it.price - it.cost) * it.qty;
        const k = it.barcode || it.name;
        const e = prods.get(k) || { name: it.name, barcode: it.barcode, qty: 0, total: 0 };
        e.qty += it.qty; e.total += it.price * it.qty;
        prods.set(k, e);
      }
    }
    return {
      id: s.id, created_at: s.created_at, username: s.username, subtotal: s.subtotal,
      discount: s.discount, total: s.total, voided: s.voided, method: s.method, paid: s.paid,
      customer_name: s.customer_name || '',
      items: its.map((i) => ({ id: i.id, name: i.name, price: i.price, qty: i.qty, returned_qty: i.returned_qty }))
    };
  });
  const refunds = rr.rows.reduce((a, r) => a + r.refund, 0);
  profit = profit - refunds + rci.rows[0].c;
  const expenses = ex.rows[0].t;
  res.json({
    date, total, count, pieces, profit, refunds, expenses,
    net_sales: total - refunds,
    net_profit: profit - expenses,
    methods,
    cash: { expected: Math.round(cash.expected), sales_cash: cash.sales_cash, pay_cash: cash.pay_cash, refunds_cash: cash.refunds_cash, exp_cash: cash.exp_cash },
    closes: closes.rows,
    returns: rr.rows,
    products: [...prods.values()].sort((a, c) => c.qty - a.qty),
    sales
  });
}));

app.get('/api/report/range', auth, adminOnly, ah(async (req, res) => {
  const from = checkDate(req.query.from);
  const to = checkDate(req.query.to);
  if (from > to) throw new HttpError(400, 'تاريخ البداية بعد النهاية');
  if ((Date.parse(to) - Date.parse(from)) / 864e5 > 400) throw new HttpError(400, 'المدة طويلة جداً');
  const P = [from, to];
  const SD = `${DAYC('s.created_at')} BETWEEN $1::date AND $2::date`;
  const q = (sql, params) => pool.query(sql, params || P);
  const [sales, items, rets, exp, expCat, byDay, top, bySeller, byMethod, slow, inv, debt] = await Promise.all([
    q(`SELECT COALESCE(SUM(s.total),0)::float8 AS total, COALESCE(SUM(s.discount),0)::float8 AS discount, COUNT(*)::int AS cnt
       FROM sales s WHERE s.voided=false AND ${SD}`),
    q(`SELECT COALESCE(SUM(si.qty),0)::float8 AS pieces, COALESCE(SUM((si.price - si.cost)::bigint * si.qty),0)::float8 AS gross
       FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE s.voided=false AND ${SD}`),
    q(`SELECT COALESCE(SUM(r.refund),0)::float8 AS refund,
         COALESCE((SELECT SUM(ri.cost::bigint * ri.qty) FROM return_items ri JOIN returns r2 ON r2.id=ri.return_id
                   WHERE ${DAYC('r2.ts')} BETWEEN $1::date AND $2::date),0)::float8 AS cost
       FROM returns r WHERE ${DAYC('r.ts')} BETWEEN $1::date AND $2::date`),
    q('SELECT COALESCE(SUM(amount),0)::float8 AS total FROM expenses WHERE day BETWEEN $1::date AND $2::date'),
    q('SELECT category, SUM(amount)::float8 AS total FROM expenses WHERE day BETWEEN $1::date AND $2::date GROUP BY category ORDER BY total DESC'),
    q(`SELECT to_char(s.created_at AT TIME ZONE '${TZ}','YYYY-MM-DD') AS d, SUM(s.total)::float8 AS total, COUNT(*)::int AS cnt
       FROM sales s WHERE s.voided=false AND ${SD} GROUP BY 1 ORDER BY 1`),
    q(`SELECT si.name, MIN(si.barcode) AS barcode, SUM(si.qty)::int AS qty, SUM(si.price::bigint * si.qty)::float8 AS total
       FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE s.voided=false AND ${SD}
       GROUP BY si.name ORDER BY qty DESC, total DESC LIMIT 10`),
    q(`SELECT s.username, SUM(s.total)::float8 AS total, COUNT(*)::int AS cnt
       FROM sales s WHERE s.voided=false AND ${SD} GROUP BY s.username ORDER BY total DESC`),
    q(`SELECT s.method, SUM(s.total)::float8 AS total, COUNT(*)::int AS cnt
       FROM sales s WHERE s.voided=false AND ${SD} GROUP BY s.method ORDER BY total DESC`),
    q(`SELECT p.id, p.name, p.barcode, p.qty, (p.qty::bigint * p.cost)::float8 AS value FROM products p
       WHERE p.qty > 0 AND NOT EXISTS (
         SELECT 1 FROM sale_items si JOIN sales s ON s.id = si.sale_id
         WHERE si.product_id = p.id AND s.voided = false AND s.created_at >= now() - interval '30 days')
       ORDER BY value DESC, p.qty DESC LIMIT 20`, []),
    q('SELECT COALESCE(SUM(qty::bigint * cost),0)::float8 AS cost_value, COALESCE(SUM(qty::bigint * price),0)::float8 AS sale_value FROM products', []),
    q(`SELECT COALESCE(SUM(b.balance),0)::float8 AS total FROM (${CUSTOMER_SELECT}) b WHERE b.balance > 0`, [])
  ]);
  const S = sales.rows[0], I = items.rows[0], R = rets.rows[0];
  const profit = I.gross - S.discount - R.refund + R.cost;
  res.json({
    from, to,
    total: S.total, count: S.cnt, discount: S.discount, pieces: I.pieces,
    refunds: R.refund, net_sales: S.total - R.refund,
    profit, expenses: exp.rows[0].total, net_profit: profit - exp.rows[0].total,
    expenses_by_category: expCat.rows,
    by_day: byDay.rows, top: top.rows, by_seller: bySeller.rows, by_method: byMethod.rows,
    slow: slow.rows, inventory: inv.rows[0], customers_debt: debt.rows[0].total
  });
}));

// ---------- users (admin) ----------
app.get('/api/users', auth, adminOnly, ah(async (req, res) => {
  const r = await pool.query('SELECT id, username, role, active, created_at, (locked_until IS NOT NULL AND locked_until > now()) AS locked FROM users ORDER BY id');
  res.json(r.rows);
}));

app.post('/api/users', auth, adminOnly, ah(async (req, res) => {
  const b = req.body || {};
  const username = String(b.username || '').trim();
  const password = String(b.password || '');
  const role = b.role === 'admin' ? 'admin' : 'staff';
  if (!/^[\p{L}\p{N}_.\-]{3,32}$/u.test(username)) throw new HttpError(400, 'اسم المستخدم 3-32 حرفاً (حروف وأرقام ونقطة وشرطة)');
  if (password.length < 6) throw new HttpError(400, 'كلمة المرور 6 أحرف على الأقل');
  try {
    await pool.query('INSERT INTO users(username, password_hash, role) VALUES($1,$2,$3)', [username, await bcrypt.hash(password, 10), role]);
  } catch (e) {
    if (e.code === '23505') throw new HttpError(409, 'اسم المستخدم موجود مسبقاً');
    throw e;
  }
  await audit(pool, req.user.username, 'إنشاء حساب', username + ' (' + (role === 'admin' ? 'مشرف' : 'موظف') + ')');
  res.status(201).json({ ok: true });
}));

app.put('/api/users/:id', auth, adminOnly, ah(async (req, res) => {
  const id = toInt(req.params.id, 0);
  const b = req.body || {};
  const u = (await pool.query('SELECT id, username FROM users WHERE id=$1', [id])).rows[0];
  if (!u) throw new HttpError(404, 'المستخدم غير موجود');
  if (b.password !== undefined) {
    const pw = String(b.password);
    if (pw.length < 6) throw new HttpError(400, 'كلمة المرور 6 أحرف على الأقل');
    await pool.query('UPDATE users SET password_hash=$1, failed_attempts=0, locked_until=NULL WHERE id=$2', [await bcrypt.hash(pw, 10), id]);
    await audit(pool, req.user.username, 'تغيير كلمة مرور', u.username);
  }
  if (b.active !== undefined) {
    if (id === req.user.id) throw new HttpError(400, 'لا يمكنك تعطيل حسابك');
    await pool.query('UPDATE users SET active=$1 WHERE id=$2', [!!b.active, id]);
    await audit(pool, req.user.username, b.active ? 'تفعيل حساب' : 'تعطيل حساب', u.username);
  }
  if (b.role !== undefined) {
    if (id === req.user.id) throw new HttpError(400, 'لا يمكنك تغيير صلاحية حسابك');
    await pool.query('UPDATE users SET role=$1 WHERE id=$2', [b.role === 'admin' ? 'admin' : 'staff', id]);
    await audit(pool, req.user.username, 'تغيير صلاحية', u.username + ' ← ' + (b.role === 'admin' ? 'مشرف' : 'موظف'));
  }
  if (b.unlock) {
    await pool.query('UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id=$1', [id]);
    await audit(pool, req.user.username, 'فك قفل حساب', u.username);
  }
  res.json({ ok: true });
}));

app.delete('/api/users/:id', auth, adminOnly, ah(async (req, res) => {
  const id = toInt(req.params.id, 0);
  if (id === req.user.id) throw new HttpError(400, 'لا يمكنك حذف حسابك');
  const r = await pool.query('DELETE FROM users WHERE id=$1 RETURNING username', [id]);
  if (!r.rows[0]) throw new HttpError(404, 'المستخدم غير موجود');
  await audit(pool, req.user.username, 'حذف حساب', r.rows[0].username);
  res.json({ ok: true });
}));

app.get('/api/audit', auth, adminOnly, ah(async (req, res) => {
  const from = req.query.from ? checkDate(req.query.from) : null;
  const to = req.query.to ? checkDate(req.query.to) : null;
  const q = String(req.query.q || '').trim().slice(0, 60);
  const r = await pool.query(
    `SELECT id, ts, username, action, details FROM audit
     WHERE ($1::date IS NULL OR ${DAYC('ts')} >= $1::date) AND ($2::date IS NULL OR ${DAYC('ts')} <= $2::date)
       AND ($3 = '' OR (username || ' ' || action || ' ' || details) ILIKE '%' || $3 || '%')
     ORDER BY id DESC LIMIT 500`, [from, to, q]);
  res.json(r.rows);
}));

const extras = require('./extras')({
  app, pool, auth, adminOnly, ah, HttpError, audit, nonneg, nonnegNum, toInt, dateOrNull, checkDate, cleanPhoto,
  TZ, DAYC, TODAY_SQL, EFF, loadSettings, getRate, requireApproval, tooMany, addFail, todayBaghdad, saleReceipt, bcrypt, path, CUSTOMER_SELECT
});

app.use('/api', (req, res) => res.status(404).json({ error: 'غير موجود' }));

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, code: err.code });
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'حجم البيانات كبير جداً' });
  if (err && err.status && err.status < 500) return res.status(err.status).json({ error: 'طلب غير صالح' });
  console.error(err);
  res.status(500).json({ error: 'حدث خطأ في الخادم' });
});

initDb()
  .then(() => extras.init())
  .then(() => app.listen(PORT, () => console.log('Cosmetic Gardenia running on port ' + PORT)))
  .catch((e) => { console.error('Database init failed:', e); process.exit(1); });
