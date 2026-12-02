import http from 'node:http';
import fs from 'node:fs';
import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { PLANS } from './config.js';
import { payment } from './payment.js';
import { fulfill, api } from './fulfill.js';

const PORT = process.env.PORT || 3000;
const SITE_URL = process.env.SITE_URL || `http://localhost:${PORT}`;
const DB = new URL(process.env.DB_FILE || './orders.json', import.meta.url);
const enabled = () => payment.ready && Boolean(process.env.API_KEY) && PLANS.some((p) => p.price > 0);

const orders = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB)) : {};
const save = () => {
  const tmp = new URL(DB.href + '.tmp');
  fs.writeFileSync(tmp, JSON.stringify(orders, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, DB);
};

process.on('uncaughtException', (e) => console.error('uncaught:', e));
process.on('unhandledRejection', (e) => console.error('unhandled:', e));

const busy = new Set();
async function process_(order) {
  if (busy.has(order.id) || !['paid', 'issuing', 'error'].includes(order.status)) return;
  busy.add(order.id);
  try { await fulfill(order, save); }
  catch (e) {
    console.error(order.id, e.message);
    order.status = 'error'; order.attempts = (order.attempts || 0) + 1; save();
  } finally { busy.delete(order.id); }
}
// Повтор незавершённых выдач (и после перезапуска сервера).
setInterval(() => Object.values(orders).filter((o) => (o.attempts || 0) < 20).forEach(process_),
  Number(process.env.RETRY_MS || 15000));

const hits = new Map();
setInterval(() => hits.clear(), 60000);

const send = (res, code, data) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
};
const readBody = async (req) => {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 65536) throw new Error('Слишком большой запрос'); chunks.push(c); }
  return Buffer.concat(chunks).toString();
};
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/') {
      const file = ['./index.html', './public/index.html'].map((p) => new URL(p, import.meta.url)).find((u) => fs.existsSync(u));
      if (!file) throw new Error('Не найден index.html: положи его рядом с server.js');
      const page = fs.readFileSync(file);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'no-referrer' });
      return res.end(page);
    }
    if (req.method === 'GET' && url.pathname === '/api/plans')
      return send(res, 200, { enabled: enabled(), plans: PLANS.filter((p) => p.price > 0) });

    if (req.method === 'POST' && url.pathname === '/api/orders') {
      if (!enabled()) return send(res, 503, { error: 'Оплата на сайте пока не подключена' });
      const ip = req.socket.remoteAddress;
      hits.set(ip, (hits.get(ip) || 0) + 1);
      if (hits.get(ip) > 20) return send(res, 429, { error: 'Слишком много попыток, подожди минуту' });
      const { planId } = JSON.parse(await readBody(req));
      const plan = PLANS.find((p) => p.id === planId && p.price > 0);
      if (!plan) return send(res, 400, { error: 'Тариф не найден' });
      const order = { id: randomUUID(), token: randomBytes(24).toString('hex'), idempotencyKey: randomUUID(),
        tariffId: plan.id, price: plan.price, status: 'new', createdAt: new Date().toISOString() };
      orders[order.id] = order; save();
      const payUrl = await payment.createPayment(order, `${SITE_URL}/?order=${order.id}&t=${order.token}`);
      return send(res, 200, { payUrl });
    }
    if (req.method === 'POST' && url.pathname === '/api/payment/webhook') {
      const paid = await payment.verifyWebhook(req.headers, await readBody(req));
      const order = paid && Object.hasOwn(orders, paid.orderId) ? orders[paid.orderId] : null;
      if (!order || Number(paid.amount) !== order.price) return send(res, 400, { error: 'Платёж не подтверждён' });
      if (order.status === 'new') { order.status = 'paid'; save(); process_(order); }
      return send(res, 200, { ok: true });
    }
    const m = req.method === 'GET' && url.pathname.match(/^\/api\/orders\/([0-9a-f-]{36})$/);
    if (m) {
      const order = orders[m[1]];
      if (!order || !same(url.searchParams.get('t') || '', order.token)) return send(res, 404, { error: 'Заказ не найден' });
      return send(res, 200, { status: order.status, access: order.access || null });
    }
    // Временная диагностика: только чтение, включается переменной DEBUG_TOKEN. После настройки убери её.
    if (req.method === 'GET' && url.pathname === '/debug' && process.env.DEBUG_TOKEN
        && same(url.searchParams.get('t') || '', process.env.DEBUG_TOKEN)) {
      const out = {};
      for (const p of ['/api/v1/products', '/api/v1/balance', '/api/v1/whitelist/packages', '/api/v1/custom-tariffs/rules']) {
        try { out[p] = (await api('GET', p)).data; } catch (e) { out[p] = 'ERROR ' + e.message; }
      }
      return send(res, 200, out);
    }
    send(res, 404, { error: 'Не найдено' });
  } catch (e) {
    console.error(e.message);
    if (res.headersSent) return res.end();
    send(res, 500, { error: 'Что-то пошло не так, попробуй ещё раз' });
  }
}).listen(PORT, () => console.log(`${SITE_URL} · продажи ${enabled() ? 'включены' : 'выключены'}`));
