/* Cosmetic Gardenia - extra screens: dashboard, orders, backups, suppliers, shop admin, push, QR, A4 invoice, my sales, audit */
(function () {
'use strict';
var CG = window.CG;
if (!CG) return;
var $ = CG.$, esc = CG.esc, num = CG.num, money = CG.money, api = CG.api, fail = CG.fail, toast = CG.toast, state = CG.state;
var isAdmin = function () { return state.user && state.user.role === 'admin'; };
var pollTimer = null, lastNew = null;

function waPhone(p) { var d = String(p || '').replace(/\D/g, ''); if (!d) return ''; if (d.indexOf('00') === 0) d = d.slice(2); else if (d.charAt(0) === '0') d = '964' + d.slice(1); return d; }
function bar(rows) {
  var max = Math.max.apply(null, rows.map(function (r) { return r.total; }).concat([1]));
  return '<div class="bars">' + rows.map(function (r) {
    return '<div class="bar"><span>' + (r.total ? Math.round(r.total / 1000) + 'k' : '') + '</span><i style="height:' + Math.max(2, Math.round(r.total / max * 90)) + 'px"></i><span>' + r.d.slice(8) + '</span></div>';
  }).join('') + '</div>';
}

/* ---------- dashboard ---------- */
CG.loadDash = async function () {
  var el = $('dashBody');
  if (!isAdmin()) { el.innerHTML = ''; return; }
  el.innerHTML = '<div class="empty">جاري التحميل...</div>';
  var d;
  try { d = await api('GET', '/api/dashboard'); } catch (e) { el.innerHTML = '<div class="empty">' + esc(e.message) + '</div>'; return; }
  var card = function (label, val, cls, go) { return '<div class="dcard ' + (cls || '') + '"' + (go ? ' data-go="' + go + '"' : '') + '><small>' + label + '</small><b>' + val + '</b></div>'; };
  var week = d.week, days = [];
  for (var i = 6; i >= 0; i--) {
    var ds = CG.todayStr(i), f = week.filter(function (w) { return w.d === ds; })[0];
    days.push({ d: ds, total: f ? f.total : 0 });
  }
  var h = '<div class="dgrid">' +
    card('مبيعات اليوم', money(d.today.total), '') + card('ربح اليوم (تقريبي)', money(d.today.profit), d.today.profit < 0 ? 'bad' : 'good') +
    card('عدد وصولات اليوم', d.today.cnt, '') + card('مبيعات هذا الشهر', money(d.month.total), '') +
    '</div><div class="card"><h2>آخر 7 أيام</h2>' + bar(days) + '</div><div class="dgrid">' +
    card('🛍 طلبات أونلاين جديدة', d.new_orders, d.new_orders ? 'warn' : '', 'orders') +
    card('⚠ مواد قاربت على النفاذ', d.low.n, d.low.n ? 'warn' : '') +
    card('⏳ صلاحية قريبة', d.expiring, d.expiring ? 'warn' : '') +
    card('ديون الزبائن', money(d.debt.total) + (d.debt.cnt ? ' <small>(' + d.debt.cnt + ')</small>' : ''), d.debt.total ? 'bad' : '') +
    card('أقساط متأخرة', money(d.overdue.total) + (d.overdue.cust ? ' <small>(' + d.overdue.cust + ' زبونة)</small>' : ''), d.overdue.total ? 'bad' : '') +
    card('ديون للمجهّزين', money(d.supplier_debt), d.supplier_debt ? 'warn' : '', 'sup') +
    '</div>';
  if (d.low.list.length) h += '<div class="card"><h2>أقرب مواد للنفاذ</h2>' + d.low.list.map(function (p) { return '<div class="lrow"><span>' + esc(p.name) + '</span><b>' + p.qty + '</b></div>'; }).join('') + '</div>';
  h += '<div class="card"><div class="lrow"><span>آخر إغلاق صندوق</span><span>' + (d.last_close ? CG.fmtDateTime(d.last_close.ts) + ' · الفرق ' + num(d.last_close.diff) : 'لا يوجد') + '</span></div>' +
    '<div class="lrow"><span>آخر نسخة احتياطية</span><span data-go="bk" style="cursor:pointer">' + (d.last_backup ? CG.fmtDateTime(d.last_backup.ts) : '<b style="color:var(--dg)">لا توجد</b>') + '</span></div></div>';
  el.innerHTML = h;
};

/* ---------- A4 invoice / quote ---------- */
CG.printA4 = function (s, kind) {
  var st = state.settings || {}, q = kind === 'quote';
  var rows = s.items.map(function (i, k) { return '<tr><td>' + (k + 1) + '</td><td>' + esc(i.name) + '</td><td>' + num(i.price) + '</td><td>' + i.qty + '</td><td>' + num(i.price * i.qty) + '</td></tr>'; }).join('');
  var html = '<div class="a4"><div class="ah"><div><h1>كوزمتك كاردينيا</h1>' + (st.shop_address ? '<div>' + esc(st.shop_address) + '</div>' : '') + (st.shop_phone ? '<div>هاتف: ' + esc(st.shop_phone) + '</div>' : '') + '</div>' +
    '<div style="text-align:left"><h1 style="color:#7c5cc4">' + (q ? 'عرض سعر' : 'فاتورة') + '</h1>' + (s.id ? '<div>رقم: ' + esc(s.id) + '</div>' : '') + '<div>التاريخ: ' + CG.fmtDate(s.created_at) + '</div>' + (q ? '<div>صالح لمدة 7 أيام</div>' : '') + '</div></div>' +
    (s.customer_name ? '<div style="margin-bottom:8px">السيد/ة: <b>' + esc(s.customer_name) + '</b>' + (s.customer_phone ? ' · ' + esc(s.customer_phone) : '') + '</div>' : '') +
    '<table><thead><tr><th>#</th><th>المادة</th><th>السعر</th><th>الكمية</th><th>المجموع</th></tr></thead><tbody>' + rows + '</tbody></table>' +
    '<div class="tt"><div><div class="l"><span>المجموع</span><span>' + num(s.subtotal) + '</span></div>' + (s.discount > 0 ? '<div class="l"><span>الخصم</span><span>' + num(s.discount) + '</span></div>' : '') +
    '<div class="l g"><span>الإجمالي</span><span>' + num(s.total) + ' د.ع</span></div>' +
    (!q && s.method === 'credit' ? '<div class="l"><span>المدفوع</span><span>' + num(s.paid) + '</span></div><div class="l"><span>المتبقي</span><span>' + num(s.total - s.paid) + '</span></div>' : '') + '</div></div>' +
    (s.installments && s.installments.length ? '<h3 style="margin-top:14px">جدول الأقساط</h3><table><tbody>' + s.installments.map(function (x) { return '<tr><td>' + x.due + '</td><td>' + num(x.amount) + ' د.ع</td></tr>'; }).join('') + '</tbody></table>' : '') +
    '<div style="margin-top:24px;text-align:center;color:#555">' + esc(st.receipt_footer || 'شكراً لزيارتكم') + ' 🌸</div></div>';
  $('receipt').innerHTML = html;
  CG.setPage('@page{size:A4;margin:10mm}');
  CG.printNow('pr');
};

/* ---------- my sales today ---------- */
CG.menu.mine = async function () {
  var rows;
  try { rows = await api('GET', '/api/sales/mine'); } catch (e) { fail(e); return; }
  var h = '<h3>🧾 ' + (isAdmin() ? 'مبيعات اليوم' : 'مبيعاتي اليوم') + '</h3>' + (rows.map(function (s, i) {
    return '<details class="rc' + (s.voided ? ' void' : '') + '"><summary>#' + s.id + ' · ' + CG.fmtTime(s.created_at) + (isAdmin() ? ' · ' + esc(s.seller) : '') + ' · ' + money(s.total) + (s.voided ? ' (ملغي)' : '') + '</summary>' +
      '<div style="margin-top:6px">' + s.items.map(function (it) { return '<div class="mut">' + esc(it.name) + ' — ' + num(it.price) + ' × ' + it.qty + (it.returned_qty ? ' (مرجع ' + it.returned_qty + ')' : '') + '</div>'; }).join('') + '</div>' +
      '<div class="row" style="margin-top:8px"><button class="ghost sm" data-pr="' + i + '">🖨 طباعة</button>' + (s.voided ? '' : '<button class="ghost sm" data-rt="' + i + '">↩ مرتجع</button><button class="danger sm" data-vd="' + i + '">إلغاء الوصل</button>') + '</div></details>';
  }).join('') || '<div class="empty">لا توجد مبيعات اليوم</div>') + '<div class="mut" style="margin-top:6px">المرتجع وإلغاء الوصل يحتاجان موافقة المشرف (كلمة مروره).</div><div class="btns"><button class="ghost" id="myX">إغلاق</button></div>';
  CG.openModal(h, true);
  $('myX').onclick = CG.closeModal;
  $('mbody').onclick = function (e) {
    var t = e.target, a;
    if ((a = t.getAttribute('data-pr')) !== null) { var s = rows[+a]; CG.printReceipt({ id: s.id, created_at: s.created_at, seller: s.seller, subtotal: s.subtotal, discount: s.discount, total: s.total, method: s.method, paid: s.paid, customer_name: s.customer_name, items: s.items }); }
    else if ((a = t.getAttribute('data-vd')) !== null) {
      var sv = rows[+a];
      CG.confirmBox('إلغاء الوصل رقم ' + sv.id + '؟ ترجع الكميات للمخزن.', async function () {
        try { await api('DELETE', '/api/sales/' + sv.id); toast('تم إلغاء الوصل'); CG.loadProducts().catch(function () {}); CG.menu.mine(); } catch (er) { fail(er); }
      });
    } else if ((a = t.getAttribute('data-rt')) !== null) returnFlow(rows[+a]);
  };
};
function returnFlow(s) {
  var items = s.items.filter(function (i) { return i.qty - i.returned_qty > 0; });
  if (!items.length) { toast('كل مواد الوصل مرجعة', true); return; }
  CG.openModal('<h3>↩ مرتجع من الوصل #' + s.id + '</h3>' + items.map(function (i) {
    var rem = i.qty - i.returned_qty;
    return '<div class="lrow"><span>' + esc(i.name) + '<br><small class="mut">المتاح للإرجاع ' + rem + '</small></span><input type="number" inputmode="numeric" min="0" max="' + rem + '" value="0" data-si="' + i.id + '" style="width:80px"></div>';
  }).join('') + '<div class="f" style="margin-top:10px"><label>سبب الإرجاع</label><input id="rtN"></div><div class="btns"><button id="rtGo">تأكيد الإرجاع</button><button class="ghost" id="rtX">إلغاء</button></div>');
  $('rtX').onclick = CG.menu.mine;
  $('rtGo').onclick = async function () {
    var list = [];
    document.querySelectorAll('#mbody input[data-si]').forEach(function (inp) { var q = CG.pint(inp.value, 0); if (q > 0) list.push({ sale_item_id: +inp.getAttribute('data-si'), qty: q }); });
    if (!list.length) { toast('حدد كمية الإرجاع', true); return; }
    this.disabled = true;
    try { var r = await api('POST', '/api/sales/' + s.id + '/return', { items: list, note: $('rtN').value.trim() }); toast('تم الإرجاع: ' + money(r.refund)); CG.loadProducts().catch(function () {}); CG.menu.mine(); }
    catch (e) { fail(e); this.disabled = false; }
  };
}

/* ---------- audit ---------- */
CG.openAudit = function () {
  CG.openModal('<h3>📜 سجل التعديلات</h3><div class="f2"><div class="f"><label>من</label><input type="date" id="auF" value="' + CG.todayStr(6) + '"></div><div class="f"><label>إلى</label><input type="date" id="auT" value="' + CG.todayStr(0) + '"></div></div><div class="f"><input id="auQ" placeholder="🔍 بحث (اسم موظف، عملية، مادة...)"></div><button id="auGo" style="width:100%">عرض</button><div id="auRes" style="margin-top:10px"></div><div class="btns"><button class="ghost" id="auX">إغلاق</button></div>', true);
  $('auX').onclick = CG.closeModal;
  async function go() {
    try {
      var r = await api('GET', '/api/audit?from=' + $('auF').value + '&to=' + $('auT').value + '&q=' + encodeURIComponent($('auQ').value.trim()));
      $('auRes').innerHTML = r.length ? '<div class="mut">' + r.length + ' سجل</div><div class="wrap"><table><tbody>' + r.map(function (a) { return '<tr><td>' + CG.fmtDateTime(a.ts) + '</td><td>' + esc(a.username) + '</td><td>' + esc(a.action) + '</td><td style="white-space:normal">' + esc(a.details) + '</td></tr>'; }).join('') + '</tbody></table></div>' : '<div class="empty">لا توجد سجلات</div>';
    } catch (e) { fail(e); }
  }
  $('auGo').onclick = go; go();
};

/* ---------- suppliers ---------- */
CG.menu.sup = async function () {
  var d;
  try { d = await api('GET', '/api/suppliers'); } catch (e) { fail(e); return; }
  var owed = d.suppliers.reduce(function (s, x) { return s + Math.max(x.owed, 0); }, 0);
  CG.openModal('<h3>🏭 ديون المجهّزين</h3><div class="mut">إجمالي المطلوب لهم: <b>' + money(owed) + '</b></div>' + (d.suppliers.map(function (x) {
    return '<div class="lrow"><span><b>' + esc(x.name) + '</b><br><small class="mut">' + x.cnt + ' استلام · مجموع ' + num(x.total) + '</small></span><span>' + (x.owed > 0 ? '<span class="badge red">' + money(x.owed) + '</span> <button class="ghost sm" data-sp="' + esc(x.name) + '" data-ow="' + x.owed + '">تسديد</button>' : '<span class="badge green">مسدّد</span>') + '</span></div>';
  }).join('') || '<div class="empty">لا يوجد مجهّزون (اكتب اسم المجهّز عند استلام البضاعة)</div>') +
    (d.payments.length ? '<h3 style="margin-top:12px">آخر التسديدات</h3>' + d.payments.slice(0, 15).map(function (p) { return '<div class="lrow"><span>' + CG.fmtDate(p.ts) + ' · ' + esc(p.supplier) + '</span><span>' + money(p.amount) + '</span></div>'; }).join('') : '') +
    '<div class="btns"><button class="ghost" id="spX">إغلاق</button></div>', true);
  $('spX').onclick = CG.closeModal;
  $('mbody').onclick = function (e) {
    var n = e.target.getAttribute('data-sp'); if (n === null) return;
    var ow = e.target.getAttribute('data-ow');
    CG.askText('تسديد للمجهّز ' + n, 'المبلغ (د.ع)', 'number', async function (v) {
      try { await api('POST', '/api/suppliers/pay', { supplier: n, amount: CG.pint(v, 0) }); toast('تم تسجيل التسديد ✓'); CG.menu.sup(); } catch (er) { fail(er); }
    }, Math.round(ow));
  };
};

/* ---------- orders ---------- */
function orderCard(o) {
  var ST = { new: 'جديد', confirmed: 'مؤكد', delivered: 'مسلّم', cancelled: 'ملغي' };
  var wa = 'مرحباً ' + o.name + '، هذا محل كوزمتك كاردينيا بخصوص طلبك رقم ' + o.id + ' بمبلغ ' + num(o.total) + ' د.ع.';
  return '<div class="ordc ' + o.status + '"><div class="lrow" style="border:0;padding:0"><b>طلب #' + o.id + ' · ' + esc(o.name) + '</b><span class="badge ' + (o.status === 'new' ? 'orange' : o.status === 'delivered' ? 'green' : o.status === 'cancelled' ? 'red' : '') + '">' + ST[o.status] + '</span></div>' +
    '<div class="mut">' + CG.fmtDateTime(o.ts) + ' · ' + esc(o.phone) + '</div><div class="mut">📍 ' + esc(o.zone_name ? o.zone_name + ' - ' : '') + esc(o.address) + '</div>' +
    o.items.map(function (i) { return '<div class="lrow"><span>' + esc(i.name) + ' × ' + i.qty + '</span><span>' + num(i.price * i.qty) + '</span></div>'; }).join('') +
    (o.coupon_discount ? '<div class="lrow"><span>كوبون ' + esc(o.coupon_code) + '</span><span>-' + num(o.coupon_discount) + '</span></div>' : '') +
    (o.delivery_fee ? '<div class="lrow"><span>التوصيل</span><span>' + num(o.delivery_fee) + '</span></div>' : '') +
    '<div class="lrow"><b>الإجمالي</b><b>' + money(o.total) + '</b></div>' +
    '<div class="mut">الدفع: ' + (o.pay_method === 'zain' ? 'زين كاش - رقم العملية ' + esc(o.pay_ref) : 'عند الاستلام') + (o.note ? ' · ملاحظة الزبون: ' + esc(o.note) : '') + '</div>' +
    '<div class="row" style="margin-top:8px"><a href="tel:' + esc(o.phone) + '" style="text-decoration:none"><button class="ghost sm">📞</button></a><a href="https://wa.me/' + waPhone(o.phone) + '?text=' + encodeURIComponent(wa) + '" target="_blank" rel="noopener" style="text-decoration:none"><button class="ghost sm">واتساب</button></a>' +
    (o.status === 'new' ? '<button class="ghost sm" data-oc="' + o.id + '">تأكيد</button>' : '') +
    (o.status === 'new' || o.status === 'confirmed' ? '<button class="sm" data-od="' + o.id + '">✅ تم التسليم</button><button class="danger sm" data-ox="' + o.id + '">رفض</button>' : '') + '</div></div>';
}
CG.menu.orders = async function () {
  var rows;
  try { rows = await api('GET', '/api/orders'); } catch (e) { fail(e); return; }
  CG.openModal('<h3>🛍 الطلبات الأونلاين</h3>' + (rows.map(orderCard).join('') || '<div class="empty">لا توجد طلبات بعد</div>') + '<div class="mut">عند الضغط على "تم التسليم" يُسجَّل بيع تلقائياً وتنقص الكميات من المخزن.</div><div class="btns"><button class="ghost" id="orX">إغلاق</button></div>', true);
  $('orX').onclick = function () { CG.closeModal(); pollOrders(true); };
  $('mbody').onclick = async function (e) {
    var t = e.target, id;
    try {
      if ((id = t.getAttribute('data-oc')) !== null) { await api('PUT', '/api/orders/' + id, { status: 'confirmed' }); CG.menu.orders(); }
      else if ((id = t.getAttribute('data-ox')) !== null) CG.confirmBox('رفض الطلب رقم ' + id + '؟', async function () { try { await api('PUT', '/api/orders/' + id, { status: 'cancelled' }); CG.menu.orders(); } catch (er) { fail(er); } });
      else if ((id = t.getAttribute('data-od')) !== null) { t.disabled = true; var r = await api('POST', '/api/orders/' + id + '/deliver', {}); toast('تم التسليم وتسجيل البيع (وصل ' + r.sale_id + ') ✓'); CG.loadProducts().catch(function () {}); CG.menu.orders(); }
    } catch (er) { fail(er); }
  };
};
async function pollOrders(silent) {
  if (!isAdmin() || !state.token) return;
  try {
    var r = await api('GET', '/api/orders/count'), n = r.new;
    var b = $('navOrd'); if (b) b.innerHTML = n ? '<span class="nbadge">' + n + '</span>' : '';
    if (lastNew !== null && n > lastNew && !silent) { toast('🛍 طلب أونلاين جديد! (' + n + ' بانتظارك)'); CG.beep(); if (state.tab === 'dash') CG.loadDash(); }
    lastNew = n;
  } catch (e) { /* ignore */ }
}

/* ---------- shop admin: link, zones, coupons ---------- */
CG.menu.shop = async function () {
  var z, c;
  try { z = await api('GET', '/api/zones'); c = await api('GET', '/api/coupons'); } catch (e) { fail(e); return; }
  var origin = location.origin;
  CG.openModal('<h3>🌐 المتجر الأونلاين</h3>' +
    '<div class="mut">رابط المتجر للزبائن:</div><div class="row"><input readonly value="' + esc(origin + '/shop') + '" style="direction:ltr" onclick="this.select()"><button class="ghost fit" id="shCopy">نسخ</button></div>' +
    '<div class="mut" style="margin-top:6px">رابط كتالوج التابلت داخل المحل (للعرض فقط، بدون طلب): ' + esc(origin + '/catalog') + '</div>' +
    '<h3 style="margin-top:14px">🚚 مناطق التوصيل</h3>' + (z.map(function (x) { return '<div class="lrow"><span>' + esc(x.name) + (x.active ? '' : ' <span class="badge red">متوقف</span>') + '</span><span>' + money(x.fee) + ' <button class="ghost sm" data-zt="' + x.id + '" data-za="' + (x.active ? 1 : 0) + '">' + (x.active ? 'إيقاف' : 'تفعيل') + '</button> <button class="danger sm" data-zd="' + x.id + '">✕</button></span></div>'; }).join('') || '<div class="mut">لا توجد مناطق: الزبون يكتب عنوانه فقط بدون أجرة توصيل.</div>') +
    '<div class="f2" style="margin-top:8px"><input id="zN" placeholder="اسم المنطقة"><input id="zF" type="number" inputmode="numeric" placeholder="أجرة التوصيل"></div><button class="ghost" id="zAdd" style="width:100%;margin-top:6px">➕ إضافة منطقة</button>' +
    '<h3 style="margin-top:14px">🎟 كوبونات الخصم</h3>' + (c.map(function (x) { return '<div class="lrow"><span><b>' + esc(x.code) + '</b> · ' + (x.kind === 'pct' ? x.value + '%' : num(x.value) + ' د.ع') + (x.min_total ? ' · من ' + num(x.min_total) : '') + '<br><small class="mut">استُخدم ' + x.used + (x.max_uses != null ? ' من ' + x.max_uses : '') + (x.expires ? ' · ينتهي ' + x.expires : '') + '</small></span><span>' + (x.active ? '' : '<span class="badge red">متوقف</span> ') + '<button class="ghost sm" data-ct="' + x.id + '" data-ca="' + (x.active ? 1 : 0) + '">' + (x.active ? 'إيقاف' : 'تفعيل') + '</button> <button class="danger sm" data-cd="' + x.id + '">✕</button></span></div>'; }).join('') || '<div class="mut">لا توجد كوبونات.</div>') +
    '<div class="f2" style="margin-top:8px"><input id="cC" placeholder="الرمز مثل EID10" style="direction:ltr"><input id="cV" type="number" inputmode="numeric" placeholder="قيمة الخصم"></div>' +
    '<div class="f2" style="margin-top:6px"><div class="seg" id="cK"><button data-k="pct" class="on">%</button><button data-k="amount">د.ع</button></div><input id="cM" type="number" inputmode="numeric" placeholder="عدد الاستخدامات (اختياري)"></div>' +
    '<div class="f2" style="margin-top:6px"><input id="cMin" type="number" inputmode="numeric" placeholder="أقل مبلغ للطلب (اختياري)"><input id="cE" type="date" title="تاريخ الانتهاء"></div>' +
    '<button class="ghost" id="cAdd" style="width:100%;margin-top:6px">➕ إضافة كوبون</button>' +
    '<div class="mut" style="margin-top:10px">العروض الموسمية (رأس السنة، العيد، بلاك فرايدي): اكتب الإعلان في الإعدادات، وحدد سعر العرض واسمه ومدته من صفحة كل مادة.</div>' +
    '<div class="btns"><button class="ghost" id="shX">إغلاق</button></div>', true);
  $('shX').onclick = CG.closeModal;
  $('shCopy').onclick = function () { try { navigator.clipboard.writeText(origin + '/shop'); toast('تم النسخ'); } catch (e) { toast('انسخه يدوياً', true); } };
  var kind = 'pct';
  $('cK').onclick = function (e) { var k = e.target.getAttribute('data-k'); if (!k) return; kind = k; this.querySelectorAll('button').forEach(function (b) { b.className = b.getAttribute('data-k') === k ? 'on' : ''; }); };
  $('zAdd').onclick = async function () { try { await api('POST', '/api/zones', { name: $('zN').value, fee: CG.pint($('zF').value, 0) }); CG.menu.shop(); } catch (e) { fail(e); } };
  $('cAdd').onclick = async function () { try { await api('POST', '/api/coupons', { code: $('cC').value, kind: kind, value: CG.pint($('cV').value, 0), max_uses: $('cM').value, min_total: CG.pint($('cMin').value, 0), expires: $('cE').value || null }); CG.menu.shop(); } catch (e) { fail(e); } };
  $('mbody').onclick = async function (e) {
    var t = e.target, id;
    try {
      if ((id = t.getAttribute('data-zt')) !== null) { await api('PUT', '/api/zones/' + id, { active: t.getAttribute('data-za') !== '1' }); CG.menu.shop(); }
      else if ((id = t.getAttribute('data-zd')) !== null) { await api('DELETE', '/api/zones/' + id); CG.menu.shop(); }
      else if ((id = t.getAttribute('data-ct')) !== null) { await api('PUT', '/api/coupons/' + id, { active: t.getAttribute('data-ca') !== '1' }); CG.menu.shop(); }
      else if ((id = t.getAttribute('data-cd')) !== null) { await api('DELETE', '/api/coupons/' + id); CG.menu.shop(); }
    } catch (er) { fail(er); }
  };
};

/* ---------- backups ---------- */
CG.menu.bk = async function () {
  var rows;
  try { rows = await api('GET', '/api/backups'); } catch (e) { fail(e); return; }
  var KIND = { auto: 'تلقائية', manual: 'يدوية', 'pre-restore': 'قبل استرجاع' };
  CG.openModal('<h3>💾 النسخ الاحتياطي</h3><div class="mut">يعمل البرنامج نسخة تلقائية كل يوم وتحفظ آخر 14 نسخة. نزّل نسخة على جهازك بين فترة وفترة للأمان.</div><button id="bkNew" style="width:100%;margin:10px 0">💾 عمل نسخة الآن</button>' +
    (rows.map(function (b) { return '<div class="lrow"><span>' + CG.fmtDateTime(b.ts) + '<br><small class="mut">' + (KIND[b.kind] || b.kind) + ' · ' + Math.round(b.size / 1024) + ' KB' + (b.username ? ' · ' + esc(b.username) : '') + '</small></span><span><button class="ghost sm" data-bd="' + b.id + '">⬇</button> <button class="ghost sm" data-br="' + b.id + '">استرجاع</button> <button class="danger sm" data-bx="' + b.id + '">✕</button></span></div>'; }).join('') || '<div class="empty">لا توجد نسخ</div>') +
    '<div class="btns"><button class="ghost" id="bkX">إغلاق</button></div>', true);
  $('bkX').onclick = CG.closeModal;
  $('bkNew').onclick = async function () { this.disabled = true; try { await api('POST', '/api/backups', {}); toast('تم عمل النسخة ✓'); CG.menu.bk(); } catch (e) { fail(e); this.disabled = false; } };
  $('mbody').onclick = async function (e) {
    var t = e.target, id;
    if ((id = t.getAttribute('data-bd')) !== null) {
      try {
        var r = await fetch('/api/backups/' + id + '/download', { headers: { Authorization: 'Bearer ' + state.token } });
        if (!r.ok) throw new Error('تعذر التنزيل');
        var blob = await r.blob(), a = document.createElement('a');
        a.href = URL.createObjectURL(blob); a.download = 'gardenia-backup-' + id + '.json.gz'; document.body.appendChild(a); a.click(); a.remove();
      } catch (er) { fail(er); }
    } else if ((id = t.getAttribute('data-bx')) !== null) CG.confirmBox('حذف هذه النسخة؟', async function () { try { await api('DELETE', '/api/backups/' + id); CG.menu.bk(); } catch (er) { fail(er); } });
    else if ((id = t.getAttribute('data-br')) !== null) {
      CG.openModal('<h3>⚠ استرجاع نسخة</h3><p>راح ترجع كل البيانات (مواد، مبيعات، زبائن، حسابات) كما كانت وقت هذه النسخة، وتضيع أي حركة بعدها. يسوي البرنامج نسخة أمان قبل الاسترجاع.</p><div class="f"><label>اكتب كلمة مرورك للتأكيد</label><input id="bkPw" type="password"></div><div class="btns"><button class="danger" id="bkGo">استرجاع</button><button class="ghost" id="bkNo">إلغاء</button></div>');
      $('bkNo').onclick = CG.menu.bk;
      $('bkGo').onclick = async function () {
        this.disabled = true;
        try { await api('POST', '/api/backups/' + id + '/restore', { password: $('bkPw').value }); CG.closeModal(); toast('تم الاسترجاع ✓'); await CG.loadProducts(); CG.setTab('dash'); }
        catch (er) { fail(er); this.disabled = false; }
      };
    }
  };
};

/* ---------- push notifications ---------- */
function b64ToU8(s) { var p = '='.repeat((4 - s.length % 4) % 4), b = (s + p).replace(/-/g, '+').replace(/_/g, '/'), r = atob(b), o = new Uint8Array(r.length); for (var i = 0; i < r.length; i++) o[i] = r.charCodeAt(i); return o; }
async function pushState() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return { ok: false, why: 'unsupported' };
  var reg = await navigator.serviceWorker.ready, sub = await reg.pushManager.getSubscription();
  return { ok: true, sub: sub, perm: Notification.permission, reg: reg };
}
async function pushOn() {
  var st = await pushState();
  if (!st.ok) throw new Error('هذا المتصفح لا يدعم الإشعارات. على الآيفون: أضف البرنامج للشاشة الرئيسية أولاً ثم افتحه منها.');
  var perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('لم تسمح بالإشعارات من إعدادات المتصفح');
  var k = await api('GET', '/api/push/key');
  if (!k.key) throw new Error('الإشعارات غير جاهزة على الخادم');
  var sub = st.sub || await st.reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToU8(k.key) });
  await api('POST', '/api/push/subscribe', { subscription: sub.toJSON() });
}
CG.menu.push = async function () {
  var st;
  try { st = await pushState(); } catch (e) { st = { ok: false }; }
  CG.openModal('<h3>🔔 إشعارات الهاتف</h3><p class="mut">يوصلك إشعار على هذا الجهاز لما يجي طلب أونلاين جديد، حتى لو البرنامج مسكّر.</p>' +
    (st.ok ? '<div class="lrow"><span>الحالة على هذا الجهاز</span><b>' + (st.sub ? '✅ مفعّلة' : '❌ غير مفعّلة') + '</b></div><div class="btns">' + (st.sub ? '<button class="ghost" id="pnTest">إرسال إشعار تجريبي</button><button class="danger" id="pnOff">إيقاف</button>' : '<button id="pnOn">تفعيل الإشعارات</button>') + '</div>' : '<div class="badge red">غير مدعومة هنا</div><p class="mut">على الآيفون: افتح البرنامج بسفاري ← زر المشاركة ← "إضافة إلى الشاشة الرئيسية"، ثم افتحه من الأيقونة وفعّل الإشعارات (يحتاج iOS 16.4 فما فوق). على الأندرويد استخدم كروم.</p>') +
    '<div class="btns"><button class="ghost" id="pnX">إغلاق</button></div>');
  $('pnX').onclick = CG.closeModal;
  if ($('pnOn')) $('pnOn').onclick = async function () { try { await pushOn(); toast('تم تفعيل الإشعارات ✓'); CG.menu.push(); } catch (e) { fail(e); } };
  if ($('pnTest')) $('pnTest').onclick = async function () { try { await api('POST', '/api/push/test', {}); toast('أُرسل إشعار تجريبي'); } catch (e) { fail(e); } };
  if ($('pnOff')) $('pnOff').onclick = async function () { try { await api('POST', '/api/push/unsubscribe', { endpoint: st.sub.endpoint }); await st.sub.unsubscribe(); toast('تم الإيقاف'); CG.menu.push(); } catch (e) { fail(e); } };
};

/* ---------- QR ---------- */
function qrSvg(text) {
  try {
    var w = new ZXing.BrowserQRCodeSvgWriter(), svg = w.write(text, 240, 240);
    return new XMLSerializer().serializeToString(svg);
  } catch (e) { return ''; }
}
CG.menu.qr = function () {
  var url = location.origin + '/shop', svg = qrSvg(url);
  CG.openModal('<h3>📱 رابط وQR المتجر</h3><div style="text-align:center">' + (svg ? '<div id="qrBox" style="display:inline-block;background:#fff;padding:10px;border-radius:12px">' + svg + '</div>' : '<div class="badge red">تعذر إنشاء الـQR</div>') + '<div style="direction:ltr;font-weight:700;margin:8px 0">' + esc(url) + '</div></div>' +
    '<div class="mut">اطبع الـQR وعلّقه بالمحل أو ضعه على الوصل، وأي زبونة تمسحه بكاميرا الهاتف تفتح المتجر. لاستخدام دومين خاص (مثل gardenia-iq.com): من Render ← الخدمة ← Settings ← Custom Domains ← Add، ثم أضف السجل (CNAME) الذي يعطيك إياه عند شركة الدومين.</div>' +
    '<div class="btns"><button id="qrPrint">🖨 طباعة</button><button class="ghost" id="qrX">إغلاق</button></div>');
  $('qrX').onclick = CG.closeModal;
  $('qrPrint').onclick = function () {
    $('receipt').innerHTML = '<div class="a4" style="text-align:center"><h1 style="font-size:40px">كوزمتك كاردينيا 🌸</h1><p style="font-size:24px">تسوّقي أونلاين وانطلب لباب بيتك</p><div style="display:inline-block;transform:scale(2);margin:90px 0">' + svg + '</div><p style="font-size:22px;direction:ltr">' + esc(url) + '</p></div>';
    CG.setPage('@page{size:A4;margin:10mm}'); CG.printNow('pr');
  };
};

/* ---------- lifecycle ---------- */
CG.onStart = function () {
  CG.flushQueue();
  if (pollTimer) clearInterval(pollTimer);
  lastNew = null;
  if (isAdmin()) { pollOrders(true); pollTimer = setInterval(function () { pollOrders(false); }, 30000); }
  if (isAdmin() && 'Notification' in window && Notification.permission === 'granted') { pushOn().catch(function () {}); }
};
CG.onLogout = function () { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } lastNew = null; };
})();
if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', function (e) { if (e.data && e.data.type === 'orders' && state.user && state.user.role === 'admin') CG.menu.orders(); });
