'use strict';
// Extra modules for Cosmetic Gardenia: dashboard, backups, suppliers, online shop (public API, orders,
// coupons, delivery zones), phone push notifications, staff "my sales" list.
const zlib = require('zlib');
const webpush = require('web-push');

module.exports = function (ctx) {
  const {
    app, pool, auth, adminOnly, ah, HttpError, audit, nonneg, toInt, dateOrNull, checkDate,
    TZ, DAYC, TODAY_SQL, EFF, loadSettings, todayBaghdad, bcrypt, path, CUSTOMER_SELECT
  } = ctx;

  // ---------- tiny in-memory rate limiter (public endpoints) ----------
  const hits = new Map();
  function limited(key, max, ms) {
    const now = Date.now();
    const arr = (hits.get(key) || []).filter((t) => now - t < ms);
    if (arr.length >= max) { hits.set(key, arr); return true; }
    arr.push(now);
    hits.set(key, arr);
    if (hits.size > 5000) { for (const [k, v] of hits) { if (!v.length || now - v[v.length - 1] > ms) hits.delete(k); } }
    return false;
  }

  const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);

  // ---------- pages ----------
  const pub = path.join(__dirname, 'public');
  app.get(['/shop', '/catalog'], (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(pub, 'shop.html')); });

  app.get('/pphoto/:id', ah(async (req, res) => {
    const r = await pool.query('SELECT photo FROM product_photos WHERE id=$1', [toInt(req.params.id, 0)]);
    const ph = r.rows[0] && r.rows[0].photo;
    const m = ph && /^data:(image\/[a-z]+);base64,(.+)$/.exec(ph);
    if (!m) return res.status(404).end();
    res.set('Content-Type', m[1]);
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(Buffer.from(m[2], 'base64'));
  }));

  // ---------- staff / admin: today's sales (for reprint, return, cancel) ----------
  app.get('/api/sales/mine', auth, ah(async (req, res) => {
    const isAdmin = req.user.role === 'admin';
    const sr = await pool.query(
      `SELECT s.id, s.created_at, s.username, s.subtotal, s.discount, s.total, s.paid, s.method, s.voided, s.tier,
              COALESCE(c.name,'') AS customer_name
       FROM sales s LEFT JOIN customers c ON c.id = s.customer_id
       WHERE ${DAYC('s.created_at')} = ${TODAY_SQL} AND ($1::boolean OR s.user_id = $2)
       ORDER BY s.id DESC LIMIT 200`, [isAdmin, req.user.id]);
    const ids = sr.rows.map((x) => x.id);
    const it = ids.length ? (await pool.query('SELECT id, sale_id, name, price, qty, returned_qty FROM sale_items WHERE sale_id = ANY($1::int[]) ORDER BY id', [ids])).rows : [];
    const by = new Map();
    it.forEach((i) => { if (!by.has(i.sale_id)) by.set(i.sale_id, []); by.get(i.sale_id).push(i); });
    res.json(sr.rows.map((s) => Object.assign({}, s, { seller: s.username, items: by.get(s.id) || [] })));
  }));

  // ---------- dashboard (admin) ----------
  app.get('/api/dashboard', auth, adminOnly, ah(async (req, res) => {
    const q = (sql, p) => pool.query(sql, p || []);
    const [today, tgross, tret, week, month, low, lowList, exp, debt, overdue, sup, orders, close, bk, perm] = await Promise.all([
      q(`SELECT COALESCE(SUM(total),0)::float8 AS total, COUNT(*)::int AS cnt, COALESCE(SUM(discount),0)::float8 AS discount FROM sales WHERE voided=false AND ${DAYC('created_at')} = ${TODAY_SQL}`),
      q(`SELECT COALESCE(SUM((si.price - si.cost)::bigint * si.qty),0)::float8 AS g FROM sale_items si JOIN sales s ON s.id = si.sale_id WHERE s.voided=false AND ${DAYC('s.created_at')} = ${TODAY_SQL}`),
      q(`SELECT COALESCE(SUM(r.refund),0)::float8 AS refund,
                COALESCE((SELECT SUM(ri.cost::bigint * ri.qty) FROM return_items ri JOIN returns r2 ON r2.id = ri.return_id WHERE ${DAYC('r2.ts')} = ${TODAY_SQL}),0)::float8 AS cost
         FROM returns r WHERE ${DAYC('r.ts')} = ${TODAY_SQL}`),
      q(`SELECT to_char(s.created_at AT TIME ZONE '${TZ}','YYYY-MM-DD') AS d, SUM(s.total)::float8 AS total
         FROM sales s WHERE s.voided=false AND ${DAYC('s.created_at')} >= ${TODAY_SQL} - 6 GROUP BY 1 ORDER BY 1`),
      q(`SELECT COALESCE(SUM(total),0)::float8 AS total, COUNT(*)::int AS cnt FROM sales WHERE voided=false AND date_trunc('month', created_at AT TIME ZONE '${TZ}') = date_trunc('month', now() AT TIME ZONE '${TZ}')`),
      q('SELECT COUNT(*)::int AS n FROM products WHERE qty <= low_threshold'),
      q('SELECT id, name, qty FROM products WHERE qty <= low_threshold ORDER BY qty, name LIMIT 6'),
      q(`SELECT COUNT(*)::int AS n FROM products WHERE qty > 0 AND expiry IS NOT NULL AND expiry <= ${TODAY_SQL} + $1::int`, [toInt((await loadSettings()).expiry_days, 60)]),
      q(`SELECT COALESCE(SUM(balance),0)::float8 AS total, COUNT(*)::int AS cnt FROM (${CUSTOMER_SELECT}) x WHERE balance > 0`),
      q(`SELECT COALESCE(SUM(amount - paid_amount),0)::float8 AS total, COUNT(DISTINCT customer_id)::int AS cust FROM installment_entries WHERE paid_amount < amount AND due < ${TODAY_SQL}`),
      q(`SELECT COALESCE(SUM(owed),0)::float8 AS total FROM (
           SELECT p.supplier, SUM(p.total - p.paid) - COALESCE((SELECT SUM(sp.amount) FROM supplier_payments sp WHERE sp.supplier = p.supplier),0) AS owed
           FROM purchases p WHERE p.supplier <> '' GROUP BY p.supplier) x WHERE owed > 0`),
      q("SELECT COUNT(*)::int AS n FROM orders WHERE status = 'new'"),
      q('SELECT ts, counted, expected, diff FROM cash_closes ORDER BY id DESC LIMIT 1'),
      q('SELECT ts, kind FROM backups ORDER BY id DESC LIMIT 1'),
      q('SELECT 1')
    ]);
    maybeAutoBackup().catch(() => {});
    const t = today.rows[0];
    const profit = tgross.rows[0].g - t.discount - tret.rows[0].refund + tret.rows[0].cost;
    res.json({
      today: { total: t.total, cnt: t.cnt, profit },
      week: week.rows,
      month: month.rows[0],
      low: { n: low.rows[0].n, list: lowList.rows },
      expiring: exp.rows[0].n,
      debt: debt.rows[0],
      overdue: overdue.rows[0],
      supplier_debt: sup.rows[0].total,
      new_orders: orders.rows[0].n,
      last_close: close.rows[0] || null,
      last_backup: bk.rows[0] || null,
      perm: perm.rowCount
    });
  }));

  // ---------- suppliers ----------
  app.get('/api/suppliers', auth, adminOnly, ah(async (req, res) => {
    const r = await pool.query(
      `SELECT p.supplier AS name, COUNT(*)::int AS cnt, SUM(p.total)::float8 AS total, SUM(p.paid)::float8 AS paid,
              COALESCE((SELECT SUM(sp.amount) FROM supplier_payments sp WHERE sp.supplier = p.supplier),0)::float8 AS later_paid
       FROM purchases p WHERE p.supplier <> '' GROUP BY p.supplier ORDER BY p.supplier`);
    const pays = await pool.query('SELECT id, supplier, amount, username, note, ts FROM supplier_payments ORDER BY id DESC LIMIT 100');
    res.json({ suppliers: r.rows.map((x) => Object.assign({}, x, { owed: x.total - x.paid - x.later_paid })), payments: pays.rows });
  }));
  app.post('/api/suppliers/pay', auth, adminOnly, ah(async (req, res) => {
    const b = req.body || {};
    const supplier = clean(b.supplier, 100);
    const amount = nonneg(b.amount, 'المبلغ');
    if (!supplier || amount <= 0) throw new HttpError(400, 'اكتب المجهّز والمبلغ');
    const ex = await pool.query('SELECT 1 FROM purchases WHERE supplier=$1 LIMIT 1', [supplier]);
    if (!ex.rows.length) throw new HttpError(404, 'المجهّز غير موجود');
    await pool.query('INSERT INTO supplier_payments(supplier, amount, username, note) VALUES($1,$2,$3,$4)', [supplier, amount, req.user.username, clean(b.note, 200)]);
    await audit(pool, req.user.username, 'تسديد لمجهّز', supplier + ' - ' + amount);
    res.status(201).json({ ok: true });
  }));

  // ---------- delivery zones & coupons (admin) ----------
  app.get('/api/zones', auth, adminOnly, ah(async (req, res) => {
    res.json((await pool.query('SELECT id, name, fee, active FROM zones ORDER BY name')).rows);
  }));
  app.post('/api/zones', auth, adminOnly, ah(async (req, res) => {
    const b = req.body || {};
    const name = clean(b.name, 80);
    if (!name) throw new HttpError(400, 'اكتب اسم المنطقة');
    await pool.query('INSERT INTO zones(name, fee, active) VALUES($1,$2,$3)', [name, nonneg(b.fee, 'أجرة التوصيل', 0), b.active !== false]);
    res.status(201).json({ ok: true });
  }));
  app.put('/api/zones/:id', auth, adminOnly, ah(async (req, res) => {
    const b = req.body || {};
    const id = toInt(req.params.id, 0);
    const cur = (await pool.query('SELECT * FROM zones WHERE id=$1', [id])).rows[0];
    if (!cur) throw new HttpError(404, 'غير موجود');
    await pool.query('UPDATE zones SET name=$1, fee=$2, active=$3 WHERE id=$4', [
      b.name !== undefined ? clean(b.name, 80) || cur.name : cur.name,
      b.fee !== undefined ? nonneg(b.fee, 'أجرة التوصيل', 0) : cur.fee,
      b.active !== undefined ? !!b.active : cur.active, id]);
    res.json({ ok: true });
  }));
  app.delete('/api/zones/:id', auth, adminOnly, ah(async (req, res) => {
    await pool.query('DELETE FROM zones WHERE id=$1', [toInt(req.params.id, 0)]);
    res.json({ ok: true });
  }));

  app.get('/api/coupons', auth, adminOnly, ah(async (req, res) => {
    res.json((await pool.query("SELECT id, code, kind, value, min_total, max_uses, used, to_char(expires,'YYYY-MM-DD') AS expires, active FROM coupons ORDER BY id DESC")).rows);
  }));
  app.post('/api/coupons', auth, adminOnly, ah(async (req, res) => {
    const b = req.body || {};
    const code = clean(b.code, 30).replace(/\s+/g, '');
    if (code.length < 3) throw new HttpError(400, 'رمز الكوبون 3 أحرف على الأقل');
    const kind = b.kind === 'amount' ? 'amount' : 'pct';
    const value = nonneg(b.value, 'قيمة الخصم');
    if (value <= 0 || (kind === 'pct' && value > 100)) throw new HttpError(400, 'قيمة الخصم غير صالحة');
    const maxUses = (b.max_uses === '' || b.max_uses == null) ? null : nonneg(b.max_uses, 'عدد الاستخدامات');
    try {
      await pool.query('INSERT INTO coupons(code, kind, value, min_total, max_uses, expires, active) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [code, kind, value, nonneg(b.min_total, 'الحد الأدنى', 0), maxUses, dateOrNull(b.expires, 'تاريخ الانتهاء') || null, b.active !== false]);
    } catch (e) {
      if (e.code === '23505') throw new HttpError(409, 'رمز الكوبون موجود مسبقاً');
      throw e;
    }
    await audit(pool, req.user.username, 'إنشاء كوبون', code + ' (' + (kind === 'pct' ? value + '%' : value + ' د.ع') + ')');
    res.status(201).json({ ok: true });
  }));
  app.put('/api/coupons/:id', auth, adminOnly, ah(async (req, res) => {
    await pool.query('UPDATE coupons SET active=$1 WHERE id=$2', [!!(req.body && req.body.active), toInt(req.params.id, 0)]);
    res.json({ ok: true });
  }));
  app.delete('/api/coupons/:id', auth, adminOnly, ah(async (req, res) => {
    await pool.query('DELETE FROM coupons WHERE id=$1', [toInt(req.params.id, 0)]);
    res.json({ ok: true });
  }));

  async function couponFor(exec, code, subtotal) {
    const c = (await exec.query("SELECT *, to_char(expires,'YYYY-MM-DD') AS expires_s FROM coupons WHERE lower(code)=lower($1)", [clean(code, 30)])).rows[0];
    if (!c || !c.active) throw new HttpError(400, 'الكوبون غير صالح');
    if (c.expires_s && c.expires_s < todayBaghdad()) throw new HttpError(400, 'انتهت صلاحية الكوبون');
    if (c.max_uses != null && c.used >= c.max_uses) throw new HttpError(400, 'انتهى عدد استخدامات الكوبون');
    if (subtotal < c.min_total) throw new HttpError(400, 'الحد الأدنى للطلب لهذا الكوبون ' + c.min_total + ' د.ع');
    const discount = c.kind === 'pct' ? Math.floor(subtotal * c.value / 100) : Math.min(c.value, subtotal);
    return { id: c.id, code: c.code, discount };
  }

  // ---------- public shop API (no login) ----------
  app.get('/api/public/config', ah(async (req, res) => {
    const s = await loadSettings();
    const zones = (await pool.query('SELECT id, name, fee FROM zones WHERE active ORDER BY name')).rows;
    res.json({
      name: 'كوزمتك كاردينيا', phone: s.shop_phone, address: s.shop_address, banner: s.shop_banner, note: s.shop_note,
      zain_number: s.pay_zain_number, enabled: s.shop_enabled !== '0', footer: s.receipt_footer, zones
    });
  }));

  app.get('/api/public/products', ah(async (req, res) => {
    const r = await pool.query(
      `SELECT p.id, p.name, p.category, p.price, ${EFF} AS eff_price, p.promo_label, p.description,
              (p.photo IS NOT NULL) AS has_photo, FLOOR(EXTRACT(EPOCH FROM p.updated_at))::int AS v,
              (SELECT COALESCE(json_agg(pp.id ORDER BY pp.pos, pp.id), '[]'::json) FROM product_photos pp WHERE pp.product_id = p.id) AS photo_ids,
              (p.qty > 0) AS in_stock, (p.qty > 0 AND p.qty <= p.low_threshold) AS low,
              LEAST(p.qty, 20) AS max_qty,
              (p.promo_price IS NOT NULL AND p.promo_price > 0 AND (p.promo_until IS NULL OR p.promo_until >= ${TODAY_SQL})) AS on_offer
       FROM products p WHERE p.online ORDER BY (p.qty > 0) DESC, p.name LIMIT 3000`);
    res.set('Cache-Control', 'public, max-age=15');
    res.json(r.rows);
  }));

  app.post('/api/public/coupon', ah(async (req, res) => {
    if (limited('cp:' + req.ip, 30, 10 * 60 * 1000)) throw new HttpError(429, 'محاولات كثيرة، حاول بعد قليل');
    const sub = nonneg(req.body && req.body.subtotal, 'المجموع', 0);
    const c = await couponFor(pool, req.body && req.body.code, sub);
    res.json({ code: c.code, discount: c.discount });
  }));

  app.post('/api/public/orders', ah(async (req, res) => {
    if (limited('ord:' + req.ip, 8, 60 * 60 * 1000)) throw new HttpError(429, 'أرسلت طلبات كثيرة، حاول بعد ساعة');
    const b = req.body || {};
    if (b.website) return res.status(201).json({ id: 0 }); // honeypot
    const s = await loadSettings();
    if (s.shop_enabled === '0') throw new HttpError(400, 'المتجر الأونلاين متوقف مؤقتاً');
    const name = clean(b.name, 80);
    const phone = clean(b.phone, 20).replace(/[^\d+]/g, '');
    const address = clean(b.address, 250);
    if (name.length < 2) throw new HttpError(400, 'اكتب الاسم');
    if (!/^\+?\d{8,15}$/.test(phone)) throw new HttpError(400, 'رقم الهاتف غير صحيح');
    if (address.length < 5) throw new HttpError(400, 'اكتب العنوان بالتفصيل');
    const payMethod = b.pay_method === 'zain' ? 'zain' : 'cod';
    const payRef = clean(b.pay_ref, 60);
    if (payMethod === 'zain' && payRef.length < 4) throw new HttpError(400, 'اكتب رقم عملية التحويل (زين كاش)');
    const items = Array.isArray(b.items) ? b.items.slice(0, 50) : [];
    if (!items.length) throw new HttpError(400, 'السلة فارغة');
    const want = new Map();
    for (const it of items) {
      const id = toInt(it && it.id, 0), q = toInt(it && it.qty, 0);
      if (id <= 0 || q <= 0 || q > 50) throw new HttpError(400, 'بيانات غير صالحة');
      want.set(id, (want.get(id) || 0) + q);
    }
    const client = await pool.connect();
    let order, orderItems;
    try {
      await client.query('BEGIN');
      const ids = [...want.keys()];
      const pr = (await client.query(
        `SELECT p.id, p.barcode, p.name, ${EFF} AS price, p.qty FROM products p WHERE p.id = ANY($1::int[]) AND p.online`, [ids])).rows;
      if (pr.length !== ids.length) throw new HttpError(400, 'إحدى المواد لم تعد متوفرة، حدّث الصفحة');
      let subtotal = 0;
      orderItems = pr.map((p) => {
        const q = want.get(p.id);
        if (q > p.qty) throw new HttpError(400, p.qty > 0 ? 'المتوفر من "' + p.name + '" ' + p.qty + ' فقط' : '"' + p.name + '" غير متوفر حالياً');
        subtotal += p.price * q;
        return { id: p.id, barcode: p.barcode, name: p.name, price: p.price, qty: q };
      });
      let zoneName = '', fee = 0;
      const zones = (await client.query('SELECT id, name, fee FROM zones WHERE active')).rows;
      if (zones.length) {
        const z = zones.filter((x) => x.id === toInt(b.zone_id, 0))[0];
        if (!z) throw new HttpError(400, 'اختر منطقة التوصيل');
        zoneName = z.name; fee = z.fee;
      }
      let couponCode = '', disc = 0;
      if (b.coupon) {
        const c = await couponFor(client, b.coupon, subtotal);
        const u = await client.query('UPDATE coupons SET used = used + 1 WHERE id=$1 AND (max_uses IS NULL OR used < max_uses)', [c.id]);
        if (!u.rowCount) throw new HttpError(400, 'انتهى عدد استخدامات الكوبون');
        couponCode = c.code; disc = c.discount;
      }
      const total = subtotal - disc + fee;
      const o = await client.query(
        `INSERT INTO orders(name, phone, address, zone_name, delivery_fee, coupon_code, coupon_discount, subtotal, total, pay_method, pay_ref, note)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id, ts`,
        [name, phone, address, zoneName, fee, couponCode, disc, subtotal, total, payMethod, payRef, clean(b.note, 300)]);
      for (const it of orderItems) {
        await client.query('INSERT INTO order_items(order_id, product_id, barcode, name, price, qty) VALUES($1,$2,$3,$4,$5,$6)', [o.rows[0].id, it.id, it.barcode, it.name, it.price, it.qty]);
      }
      await client.query('COMMIT');
      order = { id: o.rows[0].id, ts: o.rows[0].ts, subtotal, discount: disc, fee, total, name, phone, address, zone: zoneName, pay_method: payMethod };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    audit(pool, 'متجر أونلاين', 'طلب جديد', '#' + order.id + ' ' + name + ' - ' + order.total + ' د.ع').catch(() => {});
    sendPushAdmins({
      title: '🛍 طلب أونلاين جديد #' + order.id,
      body: name + ' · ' + orderItems.length + ' مادة · ' + order.total.toLocaleString('en-US') + ' د.ع' + (order.zone ? ' · ' + order.zone : ''),
      tag: 'order-' + order.id, url: '/#orders'
    }).catch(() => {});
    res.status(201).json({ id: order.id, total: order.total, subtotal: order.subtotal, discount: order.discount, fee: order.fee });
  }));

  // ---------- orders (admin) ----------
  const ORDER_STATUS = ['new', 'confirmed', 'cancelled'];
  app.get('/api/orders/count', auth, adminOnly, ah(async (req, res) => {
    res.json({ new: (await pool.query("SELECT COUNT(*)::int AS n FROM orders WHERE status='new'")).rows[0].n });
  }));
  app.get('/api/orders', auth, adminOnly, ah(async (req, res) => {
    const st = String(req.query.status || '');
    const r = await pool.query(
      `SELECT * FROM orders WHERE ($1 = '' OR status = $1) ORDER BY (status='new') DESC, id DESC LIMIT 150`, [st]);
    const ids = r.rows.map((x) => x.id);
    const it = ids.length ? (await pool.query('SELECT order_id, product_id, name, price, qty FROM order_items WHERE order_id = ANY($1::int[]) ORDER BY id', [ids])).rows : [];
    const by = new Map();
    it.forEach((i) => { if (!by.has(i.order_id)) by.set(i.order_id, []); by.get(i.order_id).push(i); });
    res.json(r.rows.map((o) => Object.assign({}, o, { items: by.get(o.id) || [] })));
  }));
  app.put('/api/orders/:id', auth, adminOnly, ah(async (req, res) => {
    const id = toInt(req.params.id, 0), b = req.body || {};
    const cur = (await pool.query('SELECT status FROM orders WHERE id=$1', [id])).rows[0];
    if (!cur) throw new HttpError(404, 'الطلب غير موجود');
    if (cur.status === 'delivered') throw new HttpError(409, 'الطلب مسلّم ولا يمكن تعديله');
    const status = b.status !== undefined ? (ORDER_STATUS.includes(b.status) ? b.status : cur.status) : cur.status;
    await pool.query('UPDATE orders SET status=$1, admin_note=COALESCE($2, admin_note), handled_by=$3 WHERE id=$4',
      [status, b.admin_note !== undefined ? clean(b.admin_note, 300) : null, req.user.username, id]);
    if (status !== cur.status) await audit(pool, req.user.username, 'تغيير حالة طلب', '#' + id + ' ← ' + status);
    res.json({ ok: true });
  }));
  app.post('/api/orders/:id/deliver', auth, adminOnly, ah(async (req, res) => {
    const id = toInt(req.params.id, 0);
    const client = await pool.connect();
    let saleId;
    try {
      await client.query('BEGIN');
      const o = (await client.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!o) throw new HttpError(404, 'الطلب غير موجود');
      if (!['new', 'confirmed'].includes(o.status)) throw new HttpError(409, 'لا يمكن تسليم هذا الطلب');
      const its = (await client.query('SELECT * FROM order_items WHERE order_id=$1 ORDER BY id', [id])).rows;
      const sub = its.reduce((a, i) => a + i.price * i.qty, 0);
      const disc = Math.min(o.coupon_discount, sub);
      const method = o.pay_method === 'zain' ? 'zain' : 'cash';
      const s = await client.query(
        `INSERT INTO sales(user_id, username, subtotal, discount, total, method, paid, channel, order_id)
         VALUES($1,$2,$3,$4,$5,$6,$7,'online',$8) RETURNING id`,
        [req.user.id, req.user.username, sub, disc, sub - disc, method, sub - disc, id]);
      saleId = s.rows[0].id;
      for (const i of its) {
        const p = i.product_id ? (await client.query('SELECT cost FROM products WHERE id=$1 FOR UPDATE', [i.product_id])).rows[0] : null;
        await client.query('INSERT INTO sale_items(sale_id, product_id, barcode, name, price, cost, qty) VALUES($1,$2,$3,$4,$5,$6,$7)',
          [saleId, p ? i.product_id : null, i.barcode, i.name, i.price, p ? p.cost : 0, i.qty]);
        if (p) await client.query('UPDATE products SET qty = GREATEST(qty - $1, 0), updated_at = now() WHERE id=$2', [i.qty, i.product_id]);
      }
      await client.query("UPDATE orders SET status='delivered', sale_id=$1, handled_by=$2 WHERE id=$3", [saleId, req.user.username, id]);
      await audit(client, req.user.username, 'تسليم طلب أونلاين', '#' + id + ' ← وصل ' + saleId);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    res.json({ ok: true, sale_id: saleId });
  }));

  // ---------- push notifications ----------
  let vapidReady = false;
  async function sendPushAdmins(payload) {
    if (!vapidReady) return;
    const subs = (await pool.query(
      "SELECT ps.id, ps.endpoint, ps.p256dh, ps.auth FROM push_subs ps JOIN users u ON u.id = ps.user_id WHERE u.role='admin' AND u.active")).rows;
    await Promise.all(subs.map(async (sb) => {
      try {
        await webpush.sendNotification({ endpoint: sb.endpoint, keys: { p256dh: sb.p256dh, auth: sb.auth } }, JSON.stringify(payload), { TTL: 3600 });
      } catch (e) {
        if (e && (e.statusCode === 404 || e.statusCode === 410)) await pool.query('DELETE FROM push_subs WHERE id=$1', [sb.id]).catch(() => {});
      }
    }));
  }
  app.get('/api/push/key', auth, ah(async (req, res) => {
    const s = await loadSettings();
    res.json({ key: vapidReady ? s.vapid_public : null });
  }));
  app.post('/api/push/subscribe', auth, ah(async (req, res) => {
    const sub = (req.body && req.body.subscription) || {};
    const endpoint = String(sub.endpoint || ''), k = sub.keys || {};
    if (!/^https:\/\//.test(endpoint) || endpoint.length > 1000 || !k.p256dh || !k.auth) throw new HttpError(400, 'اشتراك غير صالح');
    await pool.query(
      'INSERT INTO push_subs(endpoint, p256dh, auth, user_id) VALUES($1,$2,$3,$4) ON CONFLICT (endpoint) DO UPDATE SET p256dh=EXCLUDED.p256dh, auth=EXCLUDED.auth, user_id=EXCLUDED.user_id',
      [endpoint, String(k.p256dh).slice(0, 200), String(k.auth).slice(0, 100), req.user.id]);
    res.json({ ok: true });
  }));
  app.post('/api/push/unsubscribe', auth, ah(async (req, res) => {
    await pool.query('DELETE FROM push_subs WHERE endpoint=$1', [String((req.body && req.body.endpoint) || '')]);
    res.json({ ok: true });
  }));
  app.post('/api/push/test', auth, adminOnly, ah(async (req, res) => {
    await sendPushAdmins({ title: '🔔 اختبار الإشعارات', body: 'إذا شفت هذا الإشعار فالإشعارات تعمل على هاتفك', tag: 'test', url: '/' });
    res.json({ ok: true });
  }));

  // ---------- backups (admin) ----------
  const BK_TABLES = ['settings', 'users', 'customers', 'products', 'product_photos', 'zones', 'coupons', 'sales', 'sale_items',
    'customer_payments', 'returns', 'return_items', 'expenses', 'purchases', 'purchase_items', 'supplier_payments', 'cash_closes',
    'installment_entries', 'orders', 'order_items', 'audit'];

  async function createBackup(kind, username) {
    const out = { app: 'cosmetic-gardenia', version: 3, ts: new Date().toISOString(), tables: {} };
    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      for (const t of BK_TABLES) {
        out.tables[t] = (await client.query(`SELECT COALESCE(json_agg(t), '[]'::json) AS j FROM ${t} t`)).rows[0].j;
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(out)));
    const r = await pool.query('INSERT INTO backups(kind, username, size, data) VALUES($1,$2,$3,$4) RETURNING id, ts', [kind, username || '', gz.length, gz]);
    await pool.query("DELETE FROM backups WHERE kind='auto' AND id NOT IN (SELECT id FROM backups WHERE kind='auto' ORDER BY id DESC LIMIT 14)");
    await pool.query("DELETE FROM backups WHERE kind <> 'auto' AND id NOT IN (SELECT id FROM backups WHERE kind <> 'auto' ORDER BY id DESC LIMIT 10)");
    return r.rows[0];
  }
  let bkBusy = false;
  async function maybeAutoBackup() {
    if (bkBusy) return;
    bkBusy = true;
    try {
      const last = (await pool.query("SELECT ts FROM backups WHERE kind='auto' ORDER BY id DESC LIMIT 1")).rows[0];
      if (!last || Date.now() - new Date(last.ts).getTime() > 23 * 3600 * 1000) await createBackup('auto', 'تلقائي');
    } finally { bkBusy = false; }
  }

  app.get('/api/backups', auth, adminOnly, ah(async (req, res) => {
    res.json((await pool.query('SELECT id, ts, kind, username, size FROM backups ORDER BY id DESC LIMIT 40')).rows);
  }));
  app.post('/api/backups', auth, adminOnly, ah(async (req, res) => {
    const b = await createBackup('manual', req.user.username);
    await audit(pool, req.user.username, 'نسخة احتياطية يدوية', '#' + b.id);
    res.status(201).json(b);
  }));
  app.get('/api/backups/:id/download', auth, adminOnly, ah(async (req, res) => {
    const r = (await pool.query('SELECT ts, data FROM backups WHERE id=$1', [toInt(req.params.id, 0)])).rows[0];
    if (!r) throw new HttpError(404, 'النسخة غير موجودة');
    res.set('Content-Type', 'application/gzip');
    res.set('Content-Disposition', 'attachment; filename="gardenia-backup-' + new Date(r.ts).toISOString().slice(0, 10) + '.json.gz"');
    res.send(r.data);
  }));
  app.delete('/api/backups/:id', auth, adminOnly, ah(async (req, res) => {
    await pool.query('DELETE FROM backups WHERE id=$1', [toInt(req.params.id, 0)]);
    res.json({ ok: true });
  }));
  app.post('/api/backups/:id/restore', auth, adminOnly, ah(async (req, res) => {
    const id = toInt(req.params.id, 0);
    const me = (await pool.query('SELECT password_hash FROM users WHERE id=$1', [req.user.id])).rows[0];
    if (!(await bcrypt.compare(String((req.body && req.body.password) || ''), me.password_hash))) throw new HttpError(403, 'كلمة المرور غير صحيحة');
    const r = (await pool.query('SELECT ts, data FROM backups WHERE id=$1', [id])).rows[0];
    if (!r) throw new HttpError(404, 'النسخة غير موجودة');
    let snap;
    try { snap = JSON.parse(zlib.gunzipSync(r.data).toString('utf8')); } catch (e) { throw new HttpError(400, 'ملف النسخة تالف'); }
    if (!snap || snap.app !== 'cosmetic-gardenia' || !snap.tables) throw new HttpError(400, 'ملف النسخة غير صالح');
    await createBackup('pre-restore', req.user.username);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('TRUNCATE ' + BK_TABLES.join(', ') + ' RESTART IDENTITY CASCADE');
      for (const t of BK_TABLES) {
        const rows = snap.tables[t];
        if (!Array.isArray(rows) || !rows.length) continue;
        await client.query(`INSERT INTO ${t} SELECT * FROM json_populate_recordset(null::${t}, $1::json)`, [JSON.stringify(rows)]);
      }
      for (const t of BK_TABLES) {
        if (t === 'settings') continue;
        await client.query(`SELECT setval(pg_get_serial_sequence('${t}', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM ${t}), 0), 1), (SELECT MAX(id) FROM ${t}) IS NOT NULL)`);
      }
      await audit(client, req.user.username, 'استرجاع نسخة احتياطية', '#' + id + ' بتاريخ ' + new Date(r.ts).toISOString());
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    res.json({ ok: true });
  }));

  // ---------- init (after DB schema is ready) ----------
  async function init() {
    try {
      const s = await loadSettings();
      let pub_ = s.vapid_public, priv = s.vapid_private;
      if (!pub_ || !priv) {
        const k = webpush.generateVAPIDKeys();
        pub_ = k.publicKey; priv = k.privateKey;
        await pool.query("INSERT INTO settings(key, value) VALUES('vapid_public',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [pub_]);
        await pool.query("INSERT INTO settings(key, value) VALUES('vapid_private',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [priv]);
      }
      webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', pub_, priv);
      vapidReady = true;
    } catch (e) { console.error('Push init failed:', e.message); }
    setTimeout(() => maybeAutoBackup().catch((e) => console.error('Backup failed:', e.message)), 60 * 1000);
    setInterval(() => maybeAutoBackup().catch((e) => console.error('Backup failed:', e.message)), 3600 * 1000).unref();
  }

  return { init };
};
