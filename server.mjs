import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { classify } from "./mock-ai.mjs";

// Ограничение ожидания ответа модели в миллисекундах по требованиям SLA
const MODEL_TIMEOUT_MS = 300;

// Ограничение размера тела запроса (64 КБ) для защиты от переполнения памяти
const MAX_BODY_BYTES = 64 * 1024;

// Допустимые темы заявок, которые принимает UI и менеджерская воронка
const ALLOWED_TOPICS = new Set(["delivery", "pricing", "other"]);

// Стандартный ответ при любом сбое или невалидном выходе модели
const MANUAL_REVIEW_PAYLOAD = Object.freeze({
  status: "manual_review",
  topic: null,
  draft: null,
});

const defaultHtml = await readFile(new URL("./index.html", import.meta.url));

/**
 * Пишет структурированный лог события в stderr, не смешивая его со stdout.
 *
 * @param {string} level - Уровень события (info, warn, error)
 * @param {string} message - Текст сообщения с контекстом
 */
function logEvent(level, message) {
  if (process.env.NODE_ENV === "test" && level === "info") return;
  const line = `[${new Date().toISOString()}] [${level.toUpperCase()}] ${message}`;
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.info(line);
}

/**
 * Отправляет JSON-ответ с явной кодировкой UTF-8.
 *
 * @param {import("node:http").ServerResponse} response - HTTP-ответ
 * @param {number} status - HTTP-код статуса
 * @param {object} body - Сериализуемое тело ответа
 */
function sendJson(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

/**
 * Читает тело HTTP-запроса целиком с защитой от превышения лимита размера.
 *
 * @param {import("node:http").IncomingMessage} request - Входящий запрос
 * @returns {Promise<string>} Строка тела запроса в UTF-8
 */
async function readRequestText(request) {
  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of request) {
    totalBytes += chunk.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new RangeError("Request body exceeds maximum allowed size");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Разбирает и валидирует входной JSON заявки.
 * Возвращает объект с полем text или флаг невалидного ввода.
 *
 * @param {string} rawBody - Сырая строка JSON из тела запроса
 * @returns {{ ok: true, text: string } | { ok: false }} Результат валидации
 */
function parseTriageInput(rawBody) {
  if (!rawBody || rawBody.trim().length === 0) return { ok: false };

  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { ok: false };
  }

  // Отсекаем null, массивы и примитивы — ожидаем строго JSON-объект
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false };
  }
  if (typeof parsed.text !== "string" || parsed.text.trim().length === 0) {
    return { ok: false };
  }
  return { ok: true, text: parsed.text };
}

/**
 * Проверяет ответ модели: валидный JSON-объект, допустимая тема и непустой черновик.
 * При любом нарушении контракта возвращает null для перехода в manual_review.
 *
 * @param {unknown} rawOutput - Сырой ответ классификатора
 * @returns {{ topic: string, draft: string } | null} Проверенный результат или null
 */
function validateModelOutput(rawOutput) {
  if (typeof rawOutput !== "string") return null;

  let parsed;
  try {
    parsed = JSON.parse(rawOutput);
  } catch {
    return null;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  if (!ALLOWED_TOPICS.has(parsed.topic)) return null;
  if (typeof parsed.draft !== "string" || parsed.draft.trim().length === 0) {
    return null;
  }
  return { topic: parsed.topic, draft: parsed.draft };
}

/**
 * Вызывает классификатор с жёстким таймаутом и отменой через AbortSignal.
 * Promise.race страхует от провайдеров, которые игнорируют переданный signal.
 *
 * @param {Function} classifier - Функция классификации текста
 * @param {string} text - Текст входящей заявки
 * @param {number} timeoutMs - Лимит ожидания в миллисекундах
 * @returns {Promise<string>} Сырой ответ модели
 */
async function classifyWithTimeout(classifier, text, timeoutMs = MODEL_TIMEOUT_MS) {
  const controller = new AbortController();
  let timerId;

  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      controller.abort();
      reject(new Error(`Model timeout after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([
      Promise.resolve().then(() => classifier(text, { signal: controller.signal })),
      timeoutPromise,
    ]);
  } finally {
    clearTimeout(timerId);
  }
}

/**
 * Обрабатывает запрос POST /api/triage: валидирует вход, вызывает AI и мапит сбои.
 *
 * @param {import("node:http").IncomingMessage} request - Входящий запрос
 * @param {import("node:http").ServerResponse} response - HTTP-ответ
 * @param {Function} classifier - Функция классификации текста
 * @param {number} timeoutMs - Таймаут ожидания модели в мс
 */
async function handleTriage(request, response, classifier, timeoutMs) {
  const rawBody = await readRequestText(request);
  const input = parseTriageInput(rawBody);
  if (!input.ok) {
    logEvent("warn", "Отклонён некорректный ввод -> invalid_input (400)");
    return sendJson(response, 400, { status: "invalid_input" });
  }

  try {
    const rawOutput = await classifyWithTimeout(classifier, input.text, timeoutMs);
    const validated = validateModelOutput(rawOutput);
    if (!validated) {
      logEvent("warn", "Некорректный контракт ответа модели -> manual_review");
      return sendJson(response, 200, MANUAL_REVIEW_PAYLOAD);
    }
    return sendJson(response, 200, { status: "ready", ...validated });
  } catch (error) {
    logEvent("warn", `Сбой/таймаут модели (${error.message}) -> manual_review`);
    return sendJson(response, 200, MANUAL_REVIEW_PAYLOAD);
  }
}

/**
 * Маршрутизирует HTTP-запрос на главную страницу или API разбора заявок.
 *
 * @param {import("node:http").IncomingMessage} request - Входящий запрос
 * @param {import("node:http").ServerResponse} response - HTTP-ответ
 * @param {object} deps - Зависимости обработчика (html, classifier, timeoutMs)
 */
async function routeRequest(request, response, deps) {
  const { pathname } = new URL(request.url || "/", "http://127.0.0.1");

  if (request.method === "GET" && pathname === "/") {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(deps.html);
    return;
  }
  if (request.method !== "POST" || pathname !== "/api/triage") {
    return sendJson(response, 404, { status: "not_found" });
  }
  await handleTriage(request, response, deps.classifier, deps.timeoutMs);
}

/**
 * Создаёт HTTP-сервер приложения с возможностью подмены зависимостей в тестах.
 *
 * @param {object} [options] - Параметры сервера
 * @param {Function} [options.classifier] - Функция классификации (по умолчанию mock-ai)
 * @param {number} [options.timeoutMs] - Таймаут модели в мс (по умолчанию 300)
 * @param {Buffer|string} [options.html] - HTML-шаблон главной страницы
 * @returns {import("node:http").Server} Экземпляр HTTP-сервера
 */
export function createTriageServer(options = {}) {
  const deps = {
    classifier: options.classifier ?? classify,
    timeoutMs: options.timeoutMs ?? MODEL_TIMEOUT_MS,
    html: options.html ?? defaultHtml,
  };

  return createServer(async (request, response) => {
    try {
      await routeRequest(request, response, deps);
    } catch (error) {
      logEvent("error", `Критическая ошибка сервера: ${error.message}`);
      if (!response.headersSent) sendJson(response, 500, { status: "server_error" });
    }
  });
}

// Запускаем сервер только при прямом вызове `node server.mjs`, чтобы импорт в тестах не занимал порт
const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const port = Number(process.env.PORT || 3000);
  const server = createTriageServer();
  server.listen(port, "127.0.0.1", () => {
    logEvent("info", `Сервер запущен: http://127.0.0.1:${port}`);
  });
}
