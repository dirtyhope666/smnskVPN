// Показывает тарифы из API, чтобы перенести их id в config.js.
import { api } from './fulfill.js';
console.log(JSON.stringify((await api('GET', '/api/v1/products')).data, null, 2));
