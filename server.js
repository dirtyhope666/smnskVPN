import http from 'node:http';
import fs from 'node:fs';
import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { SELL, BOT_URL } from './config.js';
import { payment } from './payment.js';
import { fulfill, api } from './fulfill.js';

const PORT = process.env.PORT || 3000;
const SITE_URL = process.env.SITE_URL || `http://localhost:${PORT}`;
const DB = new URL(process.env.DB_FILE || './orders.json', import.meta.url);
const enabled = () => payment.ready && Boolean(process.env.API_KEY);

// Тарифы берём из API и кэшируем на 5 минут. Если API недоступен, используем последние известные.
const plural = (n, a, b, c) => (n % 10 === 1 && n % 100 !== 11 ? a : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? b : c);
let cache = { at: 0, plans: [] };
async function loadPlans() {
  if (cache.plans.length && Date.now() - cache.at < 300000) return cache.plans;
  try {
    const list = (await api('GET', '/api/v1/products')).data;
    const plans = list
      .filter((p) => !SELL.ids || SELL.ids.includes(p.id))
      .map((p) => {
        const cost = Number(p.partner_price_rub);
        const price = Number(SELL.prices[p.id] ?? p.retail_price_rub);
        const d = p.device_limit;
        return { id: p.id, title: p.name, price, cost, days: p.duration_days, special: p.plan_type === 'whitelist_only',
          description: (new RegExp(`(^|\\D)${p.duration_days}(\\D|$)`).test(p.name) ? '' : `${p.duration_days} ${plural(p.duration_days, 'день', 'дня', 'дней')}, `) + `до ${d} ${plural(d, 'устройства', 'устройств', 'устройств')}` };
      })
      .filter((p) => Number.isFinite(p.price) && Number.isFinite(p.cost) && p.price > 0 && p.price >= p.cost)
      .sort((a, b) => a.special - b.special || a.days - b.days || a.price - b.price);
    cache = { at: Date.now(), plans };
  } catch (e) { console.error('Тарифы не загрузились:', e.message); }
  return cache.plans;
}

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
    order.status = 'error'; order.attempts = (order.attempts || 0) + 1;
    order.nextTry = Date.now() + Math.min(3600000, 15000 * 2 ** order.attempts); save();
  } finally { busy.delete(order.id); }
}
// Повтор незавершённых выдач (и после перезапуска сервера).
setInterval(() => Object.values(orders).filter((o) => (o.attempts || 0) < 30 && Date.now() >= (o.nextTry || 0)).forEach(process_),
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
    {
      const plans = process.env.API_KEY ? await loadPlans() : [];
      return send(res, 200, { enabled: enabled(), botUrl: BOT_URL,
        plans: plans.map(({ id, title, price, description }) => ({ id, title, price, description })) });
    }

    if (req.method === 'POST' && url.pathname === '/api/orders') {
      if (!enabled()) return send(res, 503, { error: 'Оплата на сайте пока не подключена' });
      const ip = req.socket.remoteAddress;
      hits.set(ip, (hits.get(ip) || 0) + 1);
      if (hits.get(ip) > 20) return send(res, 429, { error: 'Слишком много попыток, подожди минуту' });
      const { planId } = JSON.parse(await readBody(req));
      const plan = (await loadPlans()).find((p) => p.id === planId);
      if (!plan) return send(res, 400, { error: 'Тариф не найден' });
      // Не продаём, если на партнёрском балансе не хватит денег на выдачу.
      const rub = Number((await api('GET', '/api/v1/balance')).data?.rub);
      const reserved = Object.values(orders).filter((o) => ['paid', 'issuing', 'error'].includes(o.status) && !o.access)
        .reduce((sum, o) => sum + (o.cost || 0), 0);
      if (!(rub - reserved >= plan.cost)) return send(res, 503, { error: 'Сейчас оформить на сайте нельзя. Напиши в поддержку в Telegram.' });
      const order = { id: randomUUID(), token: randomBytes(24).toString('hex'), idempotencyKey: randomUUID(),
        tariffId: plan.id, price: plan.price, cost: plan.cost, status: 'new', createdAt: new Date().toISOString() };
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
      for (const p of ['/api/v1/balance', '/api/v1/subscriptions?limit=2', '/api/v1/clients?limit=2']) {
        try { out[p] = (await api('GET', p)).data; } catch (e) { out[p] = 'ERROR ' + e.message; }
      }
      return send(res, 200, out);
    }
    // Временная тестовая покупка. Тратит деньги с партнёрского баланса, работает только с confirm=yes.
    if (req.method === 'GET' && url.pathname === '/debug/test-buy' && process.env.DEBUG_TOKEN
        && same(url.searchParams.get('t') || '', process.env.DEBUG_TOKEN)) {
      if (url.searchParams.get('confirm') !== 'yes') return send(res, 400, { error: 'Добавь в адрес &confirm=yes: это спишет деньги с баланса' });
      const tariff = Number(url.searchParams.get('tariff'));
      if (!Number.isInteger(tariff) || tariff < 1) return send(res, 400, { error: 'Укажи &tariff=номер тарифа' });
      const shape = (v) => (v && typeof v === 'object' ? (Array.isArray(v) ? v.map(shape) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x)])))
        : typeof v === 'string' ? `string(${v.length}) ${v.slice(0, 8)}…` : v);
      const client = (await api('POST', '/api/v1/clients', { body: { external_id: `test:${Date.now()}` } })).data;
      const sub = await api('POST', '/api/v1/subscriptions', { idem: randomUUID(), body: { client_id: client.id, tariff_id: tariff } });
      let last = sub;
      for (let i = 0; i < 5 && last.status === 202 && last.data?.id; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        last = await api('GET', `/api/v1/subscriptions/${last.data.id}`);
      }
      return send(res, 200, { shape_to_send_me: { status: last.status, body: shape(last.data) }, raw_for_you: last.data });
    }
    send(res, 404, { error: 'Не найдено' });
  } catch (e) {
    console.error(e.message);
    if (res.headersSent) return res.end();
    send(res, 500, { error: 'Что-то пошло не так, попробуй ещё раз' });
  }
}).listen(PORT, () => console.log(`${SITE_URL} · продажи ${enabled() ? 'включены' : 'выключены'}`));
