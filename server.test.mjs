/**
 * Исполнимые интеграционные тесты для HTTP-сервера и /api/triage.
 *
 * Проверяет обработку невалидного ввода (HTTP 400), корректный разбор,
 * ограничение ожидания модели (300 мс) и переход в manual_review при сбоях.
 * Запускается штатным тест-раннером Node.js без внешних зависимостей: `node --test`.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createTriageServer } from "./server.mjs";

/**
 * Поднимает сервер на случайном свободном порту для изоляции тестов.
 *
 * @param {object} [options] - Опции createTriageServer
 * @returns {Promise<{ baseUrl: string, close: () => Promise<void> }>} Дескриптор сервера
 */
async function startTestServer(options = {}) {
  process.env.NODE_ENV = "test";
  const server = createTriageServer(options);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const close = () => new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  return { baseUrl, close };
}

/**
 * Отправляет сырой POST-запрос в /api/triage и разбирает JSON-ответ.
 *
 * @param {string} baseUrl - Базовый URL тестового сервера
 * @param {string} rawBody - Сырая строка тела запроса
 * @returns {Promise<{ status: number, body: object }>} Код и тело ответа
 */
async function postTriageRaw(baseUrl, rawBody) {
  const response = await fetch(`${baseUrl}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: rawBody,
  });
  return { status: response.status, body: await response.json() };
}

test("POST /api/triage возвращает 400 invalid_input при невалидном вводе", async (t) => {
  const { baseUrl, close } = await startTestServer();
  t.after(close);

  const invalidPayloads = [
    "",
    "{bad-json",
    "null",
    "[]",
    JSON.stringify({}),
    JSON.stringify({ text: "" }),
    JSON.stringify({ text: "   \n\t " }),
    JSON.stringify({ text: 42 }),
  ];

  for (const rawBody of invalidPayloads) {
    const res = await postTriageRaw(baseUrl, rawBody);
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { status: "invalid_input" });
  }
});

test("POST /api/triage возвращает 200 ready для валидных тем", async (t) => {
  const { baseUrl, close } = await startTestServer();
  t.after(close);

  const cases = [
    ["Подскажите сроки доставки", "delivery"],
    ["Какая стоимость тарифа?", "pricing"],
    ["Нужна консультация по интеграции", "other"],
  ];

  for (const [text, expectedTopic] of cases) {
    const res = await postTriageRaw(baseUrl, JSON.stringify({ text }));
    assert.equal(res.status, 200);
    assert.equal(res.body.status, "ready");
    assert.equal(res.body.topic, expectedTopic);
    assert.equal(typeof res.body.draft, "string");
    assert.ok(res.body.draft.trim().length > 0);
  }
});

test("POST /api/triage возвращает manual_review при ошибках mock-ai", async (t) => {
  const { baseUrl, close } = await startTestServer();
  t.after(close);

  const failureCases = [
    "[error] проверьте оплату",
    "[bad-json] проверьте заказ",
    "[bad-topic] хочу возврат",
    "[empty-draft] неясный вопрос",
  ];

  for (const text of failureCases) {
    const res = await postTriageRaw(baseUrl, JSON.stringify({ text }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { status: "manual_review", topic: null, draft: null });
  }
});

test("POST /api/triage прерывает зависшую модель по таймауту 300 мс", async (t) => {
  const { baseUrl, close } = await startTestServer();
  t.after(close);

  const startedAt = performance.now();
  const res = await postTriageRaw(baseUrl, JSON.stringify({ text: "[timeout] заявка" }));
  const elapsedMs = performance.now() - startedAt;

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { status: "manual_review", topic: null, draft: null });
  // Имитатор ждёт 1200 мс — ответ должен прийти заметно быстрее за счёт отсечки 300 мс
  assert.ok(elapsedMs < 600, `Ожидали отсечку ~300 мс, фактически ${elapsedMs.toFixed(1)} мс`);
});

test("POST /api/triage защищён от провайдера, игнорирующего AbortSignal", async (t) => {
  let pendingTimer;
  const uncooperativeClassifier = () => new Promise((resolve) => {
    pendingTimer = setTimeout(() => resolve('{"topic":"other","draft":"ok"}'), 1_000);
  });

  const { baseUrl, close } = await startTestServer({
    classifier: uncooperativeClassifier,
    timeoutMs: 80,
  });
  t.after(async () => {
    clearTimeout(pendingTimer);
    await close();
  });

  const res = await postTriageRaw(baseUrl, JSON.stringify({ text: "проверка" }));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { status: "manual_review", topic: null, draft: null });
});

test("GET / отдаёт страницу, неизвестные маршруты возвращают 404", async (t) => {
  const { baseUrl, close } = await startTestServer();
  t.after(close);

  const pageRes = await fetch(`${baseUrl}/`);
  assert.equal(pageRes.status, 200);
  const html = await pageRes.text();
  assert.match(html, /id="triage-form"/);
  assert.match(html, /id="draft"/);

  const notFoundRes = await fetch(`${baseUrl}/unknown`);
  assert.equal(notFoundRes.status, 404);
  assert.deepEqual(await notFoundRes.json(), { status: "not_found" });
});
