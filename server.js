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
  constructor(status, message) { super(message); this.status = status; }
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
  setHeaders: (res, p) => { if (p.endsWith('.html')) res.set('Cache-Control', 'no-cache'); }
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

app.post('/api/login', ah(async (req, res) => {
  const ip = req.ip;
  if (tooMany(ip)) throw new HttpError(429, 'محاولات كثيرة، حاول بعد 10 دقائق');
  const b = req.body || {};
  const r = await pool.query('SELECT * FROM users WHERE lower(username)=lower($1)', [String(b.username || '').trim()]);
  const u = r.rows[0];
  const ok = !!(u && u.active && await bcrypt.compare(String(b.password || ''), u.password_hash));
  if (!ok) { addFail(ip); throw new HttpError(401, 'اسم المستخدم أو كلمة المرور غير صحيحة'); }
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

// ---------- products ----------
const PRODUCT_SELECT = `SELECT p.id, p.barcode, p.name, p.category, p.price, p.cost, p.qty, p.low_threshold,
  (p.photo IS NOT NULL) AS has_photo,
  FLOOR(EXTRACT(EPOCH FROM p.updated_at))::int AS v,
  COALESCE(t.q, 0)::int AS sold_today
  FROM products p
  LEFT JOIN (
    SELECT si.product_id, SUM(si.qty)::int AS q
    FROM sale_items si JOIN sales s ON s.id = si.sale_id
    WHERE s.voided = false AND s.created_at >= (date_trunc('day', now() AT TIME ZONE '${TZ}') AT TIME ZONE '${TZ}')
    GROUP BY si.product_id
  ) t ON t.product_id = p.id`;

async function getProduct(id, role) {
  const r = await pool.query(PRODUCT_SELECT + ' WHERE p.id=$1', [id]);
  const p = r.rows[0];
  if (p && role !== 'admin') delete p.cost;
  return p;
}

app.get('/api/products', auth, ah(async (req, res) => {
  const r = await pool.query(PRODUCT_SELECT + ' ORDER BY p.name');
  res.json(r.rows.map((p) => { if (req.user.role !== 'admin') delete p.cost; return p; }));
}));

app.post('/api/products', auth, ah(async (req, res) => {
  const b = req.body || {};
  const barcode = String(b.barcode || '').trim();
  const name = String(b.name || '').trim();
  if (!barcode || barcode.length > 64) throw new HttpError(400, 'الباركود غير صالح');
  if (!name || name.length > 200) throw new HttpError(400, 'اكتب اسم المادة');
  const category = String(b.category || '').trim().slice(0, 80);
  const price = nonneg(b.price, 'السعر');
  const qty = nonneg(b.qty, 'الكمية', 0);
  const thr = nonneg(b.low_threshold, 'حد التنبيه', 3);
  const cost = req.user.role === 'admin' ? nonneg(b.cost, 'سعر الشراء', 0) : 0;
  const photo = cleanPhoto(b.photo);
  let r;
  try {
    r = await pool.query(
      'INSERT INTO products(barcode,name,category,price,cost,qty,low_threshold,photo) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
      [barcode, name, category, price, cost, qty, thr, photo === undefined ? null : photo]);
  } catch (e) {
    if (e.code === '23505') throw new HttpError(409, 'هذا الباركود مسجّل مسبقاً');
    throw e;
  }
  await audit(pool, req.user.username, 'إضافة مادة', name + ' (' + barcode + ') السعر ' + price + ' الكمية ' + qty);
  res.status(201).json(await getProduct(r.rows[0].id, req.user.role));
}));

app.put('/api/products/:id', auth, ah(async (req, res) => {
  const id = toInt(req.params.id, 0);
  const b = req.body || {};
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = (await client.query('SELECT * FROM products WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!cur) throw new HttpError(404, 'المادة غير موجودة');
    const name = b.name !== undefined ? String(b.name).trim() : cur.name;
    if (!name || name.length > 200) throw new HttpError(400, 'اكتب اسم المادة');
    const category = b.category !== undefined ? String(b.category).trim().slice(0, 80) : cur.category;
    const price = b.price !== undefined ? nonneg(b.price, 'السعر') : cur.price;
    const qty = b.qty !== undefined ? nonneg(b.qty, 'الكمية') : cur.qty;
    const thr = b.low_threshold !== undefined ? nonneg(b.low_threshold, 'حد التنبيه', 3) : cur.low_threshold;
    const cost = req.user.role === 'admin' && b.cost !== undefined ? nonneg(b.cost, 'سعر الشراء', 0) : cur.cost;
    const ph = cleanPhoto(b.photo);
    const photo = ph === undefined ? cur.photo : ph;
    await client.query(
      'UPDATE products SET name=$1, category=$2, price=$3, cost=$4, qty=$5, low_threshold=$6, photo=$7, updated_at=now() WHERE id=$8',
      [name, category, price, cost, qty, thr, photo, id]);
    const ch = [];
    if (price !== cur.price) ch.push('السعر ' + cur.price + ' ← ' + price);
    if (qty !== cur.qty) ch.push('الكمية ' + cur.qty + ' ← ' + qty);
    if (name !== cur.name) ch.push('الاسم ' + cur.name + ' ← ' + name);
    if (cost !== cur.cost) ch.push('سعر الشراء ' + cur.cost + ' ← ' + cost);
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

// ---------- sales ----------
app.post('/api/sales', auth, ah(async (req, res) => {
  const b = req.body || {};
  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length || items.length > 200) throw new HttpError(400, 'السلة فارغة');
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
    const pr = await client.query('SELECT id, barcode, name, price, cost, qty FROM products WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE', [ids]);
    if (pr.rows.length !== ids.length) throw new HttpError(400, 'إحدى المواد لم تعد موجودة، حدّث الصفحة');
    let subtotal = 0;
    const lines = pr.rows.map((p) => {
      const q = want.get(p.id);
      subtotal += p.price * q;
      return { id: p.id, barcode: p.barcode, name: p.name, price: p.price, cost: p.cost, qty: q };
    });
    let discount = nonneg(b.discount, 'الخصم', 0);
    if (discount > subtotal) discount = subtotal;
    const total = subtotal - discount;
    const s = await client.query(
      'INSERT INTO sales(user_id, username, subtotal, discount, total) VALUES($1,$2,$3,$4,$5) RETURNING id, created_at',
      [req.user.id, req.user.username, subtotal, discount, total]);
    const sid = s.rows[0].id;
    for (const l of lines) {
      await client.query('INSERT INTO sale_items(sale_id, product_id, barcode, name, price, cost, qty) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [sid, l.id, l.barcode, l.name, l.price, l.cost, l.qty]);
      await client.query('UPDATE products SET qty = GREATEST(qty - $1, 0), updated_at = now() WHERE id = $2', [l.qty, l.id]);
    }
    await client.query('COMMIT');
    res.status(201).json({
      id: sid, created_at: s.rows[0].created_at, seller: req.user.username,
      subtotal, discount, total,
      items: lines.map((l) => ({ name: l.name, price: l.price, qty: l.qty }))
    });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}));

app.delete('/api/sales/:id', auth, adminOnly, ah(async (req, res) => {
  const id = toInt(req.params.id, 0);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const s = (await client.query('SELECT id, voided, total FROM sales WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!s) throw new HttpError(404, 'الوصل غير موجود');
    if (s.voided) throw new HttpError(409, 'الوصل ملغي مسبقاً');
    await client.query('UPDATE sales SET voided = true WHERE id=$1', [id]);
    const items = (await client.query('SELECT product_id, qty FROM sale_items WHERE sale_id=$1', [id])).rows;
    for (const it of items) {
      if (it.product_id) await client.query('UPDATE products SET qty = qty + $1, updated_at = now() WHERE id=$2', [it.qty, it.product_id]);
    }
    await audit(client, req.user.username, 'إلغاء وصل', 'وصل رقم ' + id + ' بمبلغ ' + s.total + ' (أُرجعت الكميات للمخزن)');
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  res.json({ ok: true });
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
    `SELECT s.id, s.created_at, s.username, s.subtotal, s.discount, s.total, s.voided
     FROM sales s WHERE (s.created_at AT TIME ZONE '${TZ}')::date = $1::date ORDER BY s.created_at DESC`, [date]);
  const ir = await pool.query(
    `SELECT si.sale_id, si.barcode, si.name, si.price, si.cost, si.qty
     FROM sale_items si JOIN sales s ON s.id = si.sale_id
     WHERE (s.created_at AT TIME ZONE '${TZ}')::date = $1::date ORDER BY si.id`, [date]);
  const bySale = new Map();
  for (const it of ir.rows) {
    if (!bySale.has(it.sale_id)) bySale.set(it.sale_id, []);
    bySale.get(it.sale_id).push(it);
  }
  let total = 0, count = 0, pieces = 0, profit = 0;
  const prods = new Map();
  const sales = sr.rows.map((s) => {
    const its = bySale.get(s.id) || [];
    if (!s.voided) {
      total += s.total; count++;
      profit -= s.discount;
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
      discount: s.discount, total: s.total, voided: s.voided,
      items: its.map((i) => ({ name: i.name, price: i.price, qty: i.qty }))
    };
  });
  res.json({
    date, total, count, pieces, profit,
    products: [...prods.values()].sort((a, c) => c.qty - a.qty),
    sales
  });
}));

// ---------- users (admin) ----------
app.get('/api/users', auth, adminOnly, ah(async (req, res) => {
  const r = await pool.query('SELECT id, username, role, active, created_at FROM users ORDER BY id');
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
    await pool.query('UPDATE users SET password_hash=$1 WHERE id=$2', [await bcrypt.hash(pw, 10), id]);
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
  const r = await pool.query('SELECT id, ts, username, action, details FROM audit ORDER BY id DESC LIMIT 200');
  res.json(r.rows);
}));

app.use('/api', (req, res) => res.status(404).json({ error: 'غير موجود' }));

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'حجم البيانات كبير جداً' });
  if (err && err.status && err.status < 500) return res.status(err.status).json({ error: 'طلب غير صالح' });
  console.error(err);
  res.status(500).json({ error: 'حدث خطأ في الخادم' });
});

initDb()
  .then(() => app.listen(PORT, () => console.log('Cosmetic Gardenia running on port ' + PORT)))
  .catch((e) => { console.error('Database init failed:', e); process.exit(1); });
