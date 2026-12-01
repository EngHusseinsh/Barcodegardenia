const express = require('express');
const crypto = require('crypto');
const { Pool } = require('pg');

const url = process.env.DATABASE_URL;
if (!url) { console.error('DATABASE_URL is required'); process.exit(1); }
const pool = new Pool({ connectionString: url, ssl: /localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false } });
const ADMIN = process.env.ADMIN_PASSWORD || '';

const h = (x) => crypto.createHash('sha256').update(String(x)).digest();
function auth(req, res, next) {
  if (!ADMIN) return res.status(500).json({ error: 'ADMIN_PASSWORD not set' });
  if (crypto.timingSafeEqual(h(req.get('x-admin-password') || ''), h(ADMIN))) return next();
  res.status(401).json({ error: 'unauthorized' });
}

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static('public'));

app.get('/api/products', async (req, res) => {
  const r = await pool.query('SELECT code, name, price FROM products');
  const o = {};
  r.rows.forEach((x) => { o[x.code] = { name: x.name, price: Number(x.price) }; });
  res.json(o);
});

app.put('/api/products/:code', auth, async (req, res) => {
  const { name, price } = req.body || {};
  const p = Number(price);
  if (!name || typeof name !== 'string' || !isFinite(p) || p < 0) return res.status(400).json({ error: 'bad input' });
  await pool.query(
    'INSERT INTO products(code,name,price) VALUES($1,$2,$3) ON CONFLICT (code) DO UPDATE SET name=$2, price=$3',
    [req.params.code, name.slice(0, 200), p]);
  res.json({ ok: true });
});

app.delete('/api/products/:code', auth, async (req, res) => {
  await pool.query('DELETE FROM products WHERE code=$1', [req.params.code]);
  res.json({ ok: true });
});

app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: 'server error' }); });

pool.query('CREATE TABLE IF NOT EXISTS products(code TEXT PRIMARY KEY, name TEXT NOT NULL, price NUMERIC(12,2) NOT NULL)')
  .then(() => app.listen(process.env.PORT || 3000, () => console.log('listening')))
  .catch((e) => { console.error(e); process.exit(1); });
