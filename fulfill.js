// Выдача доступа через партнёрский API. Выполняется только для оплаченных заказов.
const BASE = process.env.API_BASE || 'https://api.francebot.link';

export async function api(method, path, { body, idem } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.API_KEY}`,
      ...(body && { 'Content-Type': 'application/json' }),
      ...(idem && { 'Idempotency-Key': idem }),
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  if (!res.ok) throw Object.assign(new Error(`API ${method} ${path}: ${res.status} ${text.slice(0, 300)}`), { status: res.status });
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

async function ensureClient(externalId) {
  try {
    return (await api('POST', '/api/v1/clients', { body: { external_id: externalId } })).data.id;
  } catch (e) {
    // Клиент мог создаться, а ответ потеряться: ищем по external_id.
    for (let offset = 0; ; offset += 500) {
      const list = (await api('GET', `/api/v1/clients?limit=500&offset=${offset}`)).data;
      const found = list.find((c) => c.external_id === externalId);
      if (found) return found.id;
      if (list.length < 500) throw e;
    }
  }
}

// В документации формат ответа подписки не описан. После первой настоящей покупки
// посмотри ответ в логе и оставь здесь точное имя поля со ссылкой.
const LINK_FIELDS = ['subscription_url', 'subscription_link', 'access_url', 'url', 'link'];
const findLink = (sub) => LINK_FIELDS.map((f) => sub?.[f]).find((v) => typeof v === 'string') || null;

export async function fulfill(order, save) {
  if (!order.clientId) { order.clientId = await ensureClient(`web:${order.id}`); save(); }
  let res;
  if (!order.subscriptionId) {
    // Один заказ = один Idempotency-Key, в том числе при повторах.
    res = await api('POST', '/api/v1/subscriptions', {
      idem: order.idempotencyKey,
      body: { client_id: order.clientId, tariff_id: order.tariffId },
    });
    if (res.data?.id) { order.subscriptionId = res.data.id; save(); }
    else if (res.status !== 202) throw new Error('API не вернул id подписки');
  } else {
    res = await api('GET', `/api/v1/subscriptions/${order.subscriptionId}`);
  }
  if (res.status === 202) { order.status = 'issuing'; return save(); }
  order.access = findLink(res.data);
  if (!order.access) console.log('Ссылка не найдена. Поля ответа:', Object.keys(res.data || {}).join(', '));
  order.status = 'ready';
  save();
}
