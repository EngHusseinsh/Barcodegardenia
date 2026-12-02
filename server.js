const express = require('express');
const crypto = require('crypto');
const { Pool } = require('pg');

const url = process.env.DATABASE_URL;
const ADMIN = process.env.ADMIN_PASSWORD || '';
if (!url) { console.error('DATABASE_URL is required'); process.exit(1); }
if (ADMIN.length < 8) { console.error('ADMIN_PASSWORD must be set (8+ characters)'); process.exit(1); }
const pool = new Pool({ connectionString: url, ssl: /localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false } });
const SECRET = process.env.SESSION_SECRET || crypto.createHash('sha256').update('s:' + ADMIN).digest('hex');

const hashPw = (p) => { const s = crypto.randomBytes(16).toString('hex'); return s + ':' + crypto.scryptSync(p, s, 64).toString('hex'); };
const checkPw = (p, st) => {
  const [s, hex] = String(st).split(':');
  if (!s || !hex) return false;
  const a = Buffer.from(hex, 'hex'), b = crypto.scryptSync(String(p), s, 64);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
const DUMMY = hashPw('dummy-password');
const mac = (b) => crypto.createHmac('sha256', SECRET).update(b).digest('base64url');
const sign = (u) => { const b = Buffer.from(JSON.stringify({ u, e: Date.now() + 12 * 3600e3 })).toString('base64url'); return b + '.' + mac(b); };
function verify(tok) {
  if (!tok) return null;
  const [b, sig] = tok.split('.');
  if (!b || !sig) return null;
  const x = Buffer.from(mac(b)), y = Buffer.from(sig);
  if (x.length !== y.length || !crypto.timingSafeEqual(x, y)) return null;
  try { const d = JSON.parse(Buffer.from(b, 'base64url').toString()); return d.e > Date.now() ? d.u : null; } catch (e) { return null; }
}
const getCookie = (req, n) => { const m = (req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith(n + '=')); return m ? m.slice(n.length + 1) : ''; };
const setCookie = (res, v, age) => res.setHeader('Set-Cookie', 'sid=' + v + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + age + (process.env.RENDER ? '; Secure' : ''));
const w = (f) => (q, s, n) => Promise.resolve(f(q, s, n)).catch(n);

const requireUser = w(async (req, res, next) => {
  const u = verify(getCookie(req, 'sid'));
  if (!u) return res.status(401).json({ error: 'login required' });
  const r = await pool.query('SELECT username, role FROM users WHERE username=$1', [u]);
  if (!r.rows[0]) return res.status(401).json({ error: 'login required' });
  req.user = r.rows[0];
  next();
});
const requireAdmin = (req, res, next) => req.user.role === 'admin' ? next() : res.status(403).json({ error: 'admin only' });

const tries = new Map();
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));
app.use(express.static('public'));

app.post('/api/login', w(async (req, res) => {
  const ip = req.ip, now = Date.now();
  let t = tries.get(ip);
  if (!t || now - t.t > 15 * 60e3) t = { n: 0, t: now };
  if (t.n >= 10) return res.status(429).json({ error: 'too many attempts' });
  const username = String((req.body || {}).username || '').trim().toLowerCase();
  const password = String((req.body || {}).password || '');
  const r = await pool.query('SELECT username, role, password_hash FROM users WHERE username=$1', [username]);
  const row = r.rows[0];
  const ok = checkPw(password, row ? row.password_hash : DUMMY) && row;
  if (!ok) { t.n++; tries.set(ip, t); return res.status(401).json({ error: 'bad login' }); }
  tries.delete(ip);
  setCookie(res, sign(row.username), 12 * 3600);
  res.json({ username: row.username, role: row.role });
}));
app.post('/api/logout', (req, res) => { setCookie(res, '', 0); res.json({ ok: true }); });
app.get('/api/me', requireUser, (req, res) => res.json(req.user));

const bad = (m) => Object.assign(new Error(m), { status: 400 });
const DAY = "(sold_at AT TIME ZONE 'Asia/Baghdad')::date=(now() AT TIME ZONE 'Asia/Baghdad')::date";
app.get('/api/products', requireUser, w(async (req, res) => {
  const r = await pool.query('SELECT p.code,p.name,p.price,p.stock,p.details,p.image,COALESCE(s.q,0) AS sold FROM products p LEFT JOIN (SELECT code,SUM(qty) q FROM sales_items WHERE ' + DAY + ' GROUP BY code) s ON s.code=p.code');
  const o = {};
  r.rows.forEach((x) => { o[x.code] = { name: x.name, price: Number(x.price), stock: x.stock, details: x.details, image: x.image, sold: Number(x.sold) }; });
  res.json(o);
}));
app.put('/api/products/:code', requireUser, requireAdmin, w(async (req, res) => {
  const b = req.body || {};
  const old = (await pool.query('SELECT * FROM products WHERE code=$1', [req.params.code])).rows[0] || {};
  const name = b.name ?? old.name, price = Number(b.price ?? old.price), stock = Math.floor(Number(b.stock ?? old.stock ?? 0));
  const details = String(b.details ?? old.details ?? '').slice(0, 2000);
  const image = b.image === undefined ? (old.image || '') : String(b.image);
  if (!name || typeof name !== 'string' || !isFinite(price) || price < 0 || !isFinite(stock) || stock < 0) throw bad('bad input');
  if (image && (!image.startsWith('data:image/') || image.length > 200000)) throw bad('bad image');
  await pool.query('INSERT INTO products(code,name,price,stock,details,image) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (code) DO UPDATE SET name=$2,price=$3,stock=$4,details=$5,image=$6', [req.params.code, name.slice(0, 200), price, stock, details, image]);
  res.json({ ok: true });
}));
app.delete('/api/products/:code', requireUser, requireAdmin, w(async (req, res) => {
  await pool.query('DELETE FROM products WHERE code=$1', [req.params.code]);
  res.json({ ok: true });
}));
app.post('/api/sales', requireUser, w(async (req, res) => {
  const items = (req.body || {}).items;
  if (!Array.isArray(items) || !items.length || items.length > 200) throw bad('bad input');
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    let total = 0;
    for (const it of items) {
      const code = String(it.code), q = Math.floor(Number(it.qty));
      if (!(q > 0 && q <= 10000)) throw bad('bad qty');
      const r = await c.query('SELECT name,price FROM products WHERE code=$1 FOR UPDATE', [code]);
      if (!r.rows[0]) throw bad('unknown item');
      const price = Number(r.rows[0].price);
      total += price * q;
      await c.query('INSERT INTO sales_items(code,name,price,qty,username) VALUES($1,$2,$3,$4,$5)', [code, r.rows[0].name, price, q, req.user.username]);
      await c.query('UPDATE products SET stock=GREATEST(stock-$2,0) WHERE code=$1', [code, q]);
    }
    await c.query('COMMIT');
    res.json({ ok: true, total });
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}));
app.get('/api/sales/today', requireUser, requireAdmin, w(async (req, res) => {
  const r = await pool.query('SELECT sold_at,name,price,qty,username FROM sales_items WHERE ' + DAY + ' ORDER BY sold_at DESC LIMIT 500');
  res.json(r.rows.map((x) => ({ sold_at: x.sold_at, name: x.name, price: Number(x.price), qty: x.qty, username: x.username })));
}));

app.get('/api/users', requireUser, requireAdmin, w(async (req, res) => {
  const r = await pool.query('SELECT username, role FROM users ORDER BY role, username');
  res.json(r.rows);
}));
app.post('/api/users', requireUser, requireAdmin, w(async (req, res) => {
  const username = String((req.body || {}).username || '').trim().toLowerCase();
  const password = String((req.body || {}).password || '');
  if (!/^[\p{L}\p{N}_.-]{2,32}$/u.test(username) || username === 'admin') return res.status(400).json({ error: 'bad username' });
  if (password.length < 6) return res.status(400).json({ error: 'password must be 6+ characters' });
  const r = await pool.query("INSERT INTO users(username,password_hash,role) VALUES($1,$2,'staff') ON CONFLICT DO NOTHING", [username, hashPw(password)]);
  if (!r.rowCount) return res.status(409).json({ error: 'username already exists' });
  res.json({ ok: true });
}));
app.delete('/api/users/:u', requireUser, requireAdmin, w(async (req, res) => {
  await pool.query("DELETE FROM users WHERE username=$1 AND role<>'admin'", [req.params.u]);
  res.json({ ok: true });
}));

app.use((err, req, res, next) => { if (!err.status) console.error(err); res.status(err.status || 500).json({ error: err.status ? err.message : 'server error' }); });

(async () => {
  await pool.query('CREATE TABLE IF NOT EXISTS products(code TEXT PRIMARY KEY, name TEXT NOT NULL, price NUMERIC(12,2) NOT NULL)');
  await pool.query("ALTER TABLE products ADD COLUMN IF NOT EXISTS stock INTEGER NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS details TEXT NOT NULL DEFAULT '', ADD COLUMN IF NOT EXISTS image TEXT NOT NULL DEFAULT ''");
  await pool.query('CREATE TABLE IF NOT EXISTS sales_items(id SERIAL PRIMARY KEY, sold_at TIMESTAMPTZ NOT NULL DEFAULT now(), code TEXT NOT NULL, name TEXT NOT NULL, price NUMERIC(12,2) NOT NULL, qty INTEGER NOT NULL, username TEXT NOT NULL)');
  await pool.query('CREATE TABLE IF NOT EXISTS users(username TEXT PRIMARY KEY, password_hash TEXT NOT NULL, role TEXT NOT NULL)');
  await pool.query("INSERT INTO users(username,password_hash,role) VALUES('admin',$1,'admin') ON CONFLICT (username) DO UPDATE SET password_hash=$1, role='admin'", [hashPw(ADMIN)]);
  app.listen(process.env.PORT || 3000, () => console.log('listening'));
})().catch((e) => { console.error(e); process.exit(1); });
