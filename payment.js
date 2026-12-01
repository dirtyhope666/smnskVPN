// Подключение платёжной системы. Пока она не подключена, продажи на сайте выключены.
//
// createPayment(order, returnUrl) -> адрес страницы оплаты (сумма order.price, метка order.id).
// verifyWebhook(headers, rawBody) -> { orderId, amount } ТОЛЬКО для подтверждённой оплаты,
//   иначе null. Обязательно проверяй подпись или запрашивай статус платежа у провайдера:
//   по этому ответу с твоего партнёрского баланса покупается подписка.
export const payment = {
  ready: false,
  async createPayment(order, returnUrl) { throw new Error('Оплата не подключена'); },
  async verifyWebhook(headers, rawBody) { return null; },
};
