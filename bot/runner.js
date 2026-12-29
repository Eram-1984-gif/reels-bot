'use strict';
// Бот на GitHub Actions. Команды: node bot/runner.js generate | poll
// Логика сценария (Code-узлы) берётся из workflow.json без изменений: те же правила, что проверялись в n8n.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const nodeHttp = require('node:http');
const nodeHttps = require('node:https');

const ROOT = path.resolve(__dirname, '..');
const STATE_DIR = process.env.STATE_DIR || path.join(ROOT, 'state');
const { createStateStore, attemptPublication, errorText } = require('./publication-state');
const { findScriptFactIssues } = require('./script-facts');
const WF = JSON.parse(fs.readFileSync(path.join(__dirname, 'workflow.json'), 'utf8'));
const CODE = Object.fromEntries(WF.nodes.filter(n => n.parameters && n.parameters.jsCode).map(n => [n.name, n.parameters.jsCode]));

// ---------- настройки (.env целиком лежит в одном секрете ENV_FILE) ----------
function loadEnvFile(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    if (process.env[m[1]] === undefined || process.env[m[1]] === '') process.env[m[1]] = v;
  }
}
loadEnvFile(process.env.ENV_FILE);
if (process.env.ENV_FILE) {
  // значения секретов не должны попадать в журнал
  for (const line of process.env.ENV_FILE.split(/\r?\n/)) {
    const m = /^\s*[A-Za-z_][A-Za-z0-9_]*\s*=(.*)$/.exec(line);
    const v = m && m[1].trim().replace(/^["']|["']$/g, '');
    if (v && v.length >= 8 && !/^(true|false|https?:\/\/)/.test(v)) console.log('::add-mask::' + v);
  }
}
const env = process.env;
const E = (k, d = '') => (env[k] === undefined || env[k] === '' ? d : String(env[k]).trim().replace(/^["']|["']$/g, ''));
const API = {
  gemini: E('GEMINI_BASE', 'https://generativelanguage.googleapis.com'),
  telegram: E('TELEGRAM_BASE', 'https://api.telegram.org'),
  postzen: E('POSTZEN_BASE', 'https://api.postzen.dev'),
  wiki: E('WIKI_BASE', 'https://wikimedia.org'),
  rss: E('RSS_URL', 'https://lenta.ru/rss/news'),
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(...a);

// fetch в Node скрывает исходную ошибку в cause и имеет собственные лимиты Undici.
function errorDetails(error) {
  const messages = [];
  const seen = new Set();
  let current = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    const message = String(current.message || current);
    const code = current.code ? ` [${current.code}]` : '';
    const line = message + code;
    if (!messages.includes(line)) messages.push(line);
    current = current.cause;
  }
  return messages.join(' ← ') || 'Неизвестная сетевая ошибка';
}

// Для Gemini 3 reasoning расходует тот же maxOutputTokens, что и видимый JSON.
// Невысокий уровень оставляет место для сценария и уменьшает число MAX_TOKENS.
function configureScriptBody(body, model, afterMaxTokens = false) {
  const next = JSON.parse(JSON.stringify(body));
  const generation = next.generationConfig || (next.generationConfig = {});
  if (/^gemini-3[.-]/i.test(model)) {
    generation.thinkingConfig = { ...(generation.thinkingConfig || {}), thinkingLevel: 'LOW' };
  } else if (/^gemini-2[.-]5/i.test(model)) {
    generation.thinkingConfig = { ...(generation.thinkingConfig || {}), thinkingBudget: 1024 };
  }
  if (afterMaxTokens) {
    generation.temperature = Math.min(Number(generation.temperature) || 0.9, 0.5);
    const part = next.contents && next.contents[0] && next.contents[0].parts && next.contents[0].parts[0];
    if (part) part.text += '\n\nПрошлый ответ обрезался по лимиту токенов. Не выводи рассуждения: сразу верни компактный JSON со сценами и короткими комментариями.';
  }
  return next;
}

// ---------- время по Москве ----------
function mkNow(ms = Date.now()) {
  const t = new Date(ms + 3 * 3600e3);
  const p = (n, l = 2) => String(n).padStart(l, '0');
  const o = {
    setZone: () => o,
    get hour() { return t.getUTCHours(); },
    get weekday() { return ((t.getUTCDay() + 6) % 7) + 1; },
    toFormat: f => f.replace('yyyy', p(t.getUTCFullYear(), 4)).replace('MM', p(t.getUTCMonth() + 1)).replace('dd', p(t.getUTCDate())),
    minus: ({ days = 0 } = {}) => mkNow(ms - days * 864e5),
  };
  return o;
}

// ---------- запуск Code-узлов из workflow.json ----------
function runCode(name, { input = {}, inputs = null, outputs = {}, runIndex = 0, mode = 'production' } = {}) {
  if (!CODE[name]) throw new Error('Нет Code-узла «' + name + '» в workflow.json');
  const $ = (n) => {
    if (!(n in outputs)) throw new Error('Node "' + n + '" has not been executed');
    const arr = Array.isArray(outputs[n]) ? outputs[n] : [outputs[n]];
    return { first: () => ({ json: arr[0] }), all: () => arr.map(json => ({ json })), item: { json: arr[0] } };
  };
  const $input = { first: () => ({ json: inputs ? inputs[0] : input }), all: () => (inputs || [input]).map(json => ({ json })) };
  const f = new Function('$', '$input', '$now', '$execution', '$env', '$json', 'items', '$runIndex', CODE[name]);
  const out = f($, $input, mkNow(), { mode }, env, input, [{ json: input }], runIndex);
  return (out || []).map(x => x.json);
}

// ---------- HTTP ----------
async function http(url, { method = 'GET', headers = {}, body, timeout = 60000, tries = 1, wait = 5000, as = 'json' } = {}) {
  let last;
  for (let i = 1; i <= tries; i++) {
    try {
      const res = await fetch(url, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)), signal: AbortSignal.timeout(timeout) });
      const text = await res.text();
      if (!res.ok) {
        const error = new Error(res.status + ' - ' + text.slice(0, 500));
        error.httpStatus = res.status;
        throw error;
      }
      if (as === 'text') return text;
      try { return JSON.parse(text); } catch (e) { return text ? { data: text } : {}; }
    } catch (e) {
      last = new Error(errorDetails(e), { cause: e });
      if (Number.isInteger(e.httpStatus)) last.httpStatus = e.httpStatus;
      if (i < tries) await sleep(wait);
    }
  }
  throw last;
}

// Долгий локальный /build нельзя отправлять через встроенный fetch: Undici по умолчанию
// обрывает ожидание заголовков через 5 минут, хотя AbortSignal задан на 25 минут.
// node:http не имеет этого скрытого лимита. POST не повторяем: исход сборки после обрыва неизвестен.
async function httpLong(url, { method = 'POST', headers = {}, body, timeout = 1500000 } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const payload = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const requestHeaders = { ...headers };
    if (payload) {
      requestHeaders['Content-Type'] = requestHeaders['Content-Type'] || 'application/json';
      requestHeaders['Content-Length'] = payload.length;
    }
    const transport = target.protocol === 'https:' ? nodeHttps : nodeHttp;
    const req = transport.request(target, { method, headers: requestHeaders });
    const timer = setTimeout(() => {
      const error = new Error(`Запрос не завершился за ${timeout} мс`);
      error.code = 'HTTP_TOTAL_TIMEOUT';
      req.destroy(error);
    }, timeout);

    req.on('response', res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', error => {
        clearTimeout(timer);
        reject(new Error(errorDetails(error), { cause: error }));
      });
      res.on('end', () => {
        clearTimeout(timer);
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`${res.statusCode} - ${text.slice(0, 500)}`));
          return;
        }
        try { resolve(JSON.parse(text)); } catch (e) { resolve(text ? { data: text } : {}); }
      });
    });
    req.on('error', error => {
      clearTimeout(timer);
      reject(new Error(errorDetails(error), { cause: error }));
    });
    if (payload) req.write(payload);
    req.end();
  });
}
const tg = (method, payload, opts = {}) => http(`${API.telegram}/bot${E('TELEGRAM_BOT_TOKEN')}/${method}`, { method: 'POST', body: payload, timeout: 60000, ...opts });
const notify = async (text) => { try { await tg('sendMessage', { chat_id: E('TELEGRAM_CHAT_ID'), text: String(text).slice(0, 3900) }); } catch (e) { log('Telegram: не удалось отправить сообщение: ' + e.message); } };
const gemini = (model, body) => http(`${API.gemini}/v1beta/models/${model}:generateContent`, { method: 'POST', headers: { 'x-goog-api-key': E('GEMINI_API_KEY') }, body, timeout: 120000, tries: 3, wait: 5000 });

const store = createStateStore(STATE_DIR);
const { readJson, writeJson } = store;

// ---------- builder (Python) ----------
let builderProc = null;
async function startBuilder() {
  const url = E('BUILDER_URL');
  if (url) return url;
  const port = 8000;
  const dirs = { WORK_DIR: STATE_DIR, MUSIC_DIR: path.join(ROOT, 'music'), PIPER_DIR: path.join(ROOT, '.voices') };
  builderProc = spawn(E('PYTHON', 'python3'), ['-m', 'uvicorn', 'app:app', '--host', '127.0.0.1', '--port', String(port)], { cwd: path.join(ROOT, 'builder'), env: { ...env, ...dirs }, stdio: ['ignore', 'inherit', 'inherit'] });
  builderProc.on('exit', c => { if (c) log('builder завершился с кодом ' + c); });
  for (let i = 0; i < 60; i++) {
    try { await http(`http://127.0.0.1:${port}/health`, { timeout: 3000 }); return `http://127.0.0.1:${port}`; } catch (e) { await sleep(1000); }
  }
  throw new Error('builder не запустился за 60 секунд');
}
const stopBuilder = () => { try { if (builderProc) builderProc.kill(); } catch (e) { /* ignore */ } };

// ---------- Supabase: удаление видео ----------
async function deleteVideo(name) {
  if (!name) return;
  const m = /https?:\/\/([a-z0-9]+)\.supabase\.co/i.exec(E('SUPABASE_URL'));
  if (!m) return;
  const key = E('SUPABASE_SERVICE_KEY');
  const h = { apikey: key }; if (!key.startsWith('sb_')) h.Authorization = 'Bearer ' + key;
  const bucket = E('SUPABASE_BUCKET', 'reels');
  for (const n of [name, name.replace(/\.[^.]+$/, '') + '_cover.jpg']) {
    try { await fetch(`https://${m[1].toLowerCase()}.supabase.co/storage/v1/object/${bucket}/${n}`, { method: 'DELETE', headers: h, signal: AbortSignal.timeout(60000) }); } catch (e) { /* не критично */ }
  }
}

// ---------- публикация (PostZen + независимый канал Telegram) ----------
function telegramRetryStatus(error) {
  // 429 — сервер явно не принял сообщение и указал режим повтора.
  if (error && error.httpStatus === 429) return 'retryable';
  // Остальные HTTP-ответы требуют исправления запроса/доступа, а не бесконечного цикла.
  if (Number.isInteger(error && error.httpStatus) && error.httpStatus < 500) return 'blocked';
  // Обрыв после отправки и 5xx не доказывают, что Telegram не создал сообщение.
  return 'unknown';
}

async function sendChannelCopy(s, v) {
  if (!E('TELEGRAM_CHANNEL_ID')) return;
  const channelCaption = ((s.fullCaption || '') + (v.credits_text ? '\n\n' + v.credits_text : '')).slice(0, 1020);
  const delivered = readJson('channel_success.json', null);
  if (delivered && delivered.name === v.name) {
    log('Telegram-канал: ролик ' + v.name + ' уже отправлен, повтор пропущен.');
    return;
  }
  const existingRetry = readJson('channel_retry.json', null);
  if (existingRetry && existingRetry.name === v.name && ['unknown', 'blocked'].includes(existingRetry.status)) {
    log('Telegram-канал: повтор ' + v.name + ' заблокирован до сверки с каналом (' + existingRetry.status + ').');
    return;
  }
  try {
    // POST без idempotency key нельзя повторять после обрыва ответа: Telegram мог
    // уже создать сообщение. Явный 429 безопасен, неизвестный исход требует сверки.
    await tg('sendVideo', { chat_id: E('TELEGRAM_CHANNEL_ID'), video: v.video_url, supports_streaming: true, caption: channelCaption }, { tries: 1, timeout: 120000 });
  } catch (e) {
    const status = telegramRetryStatus(e);
    try {
      writeJson('channel_retry.json', {
        name: v.name,
        video_url: v.video_url,
        caption: channelCaption,
        attempts: 0,
        status,
        last_error: String(e.message || e).slice(0, 300),
        created: Date.now(),
      });
    } catch (writeError) { log('Не удалось сохранить channel_retry.json: ' + writeError.message); }
    const advice = status === 'retryable'
      ? 'Следующий запуск poll повторит отправку: сервер явно вернул 429.'
      : 'Автоматический повтор остановлен до сверки с каналом, чтобы не создать дубль.';
    await notify('⚠️ Не удалось подтвердить дубль в Telegram-канал: ' + e.message.slice(0, 300) + '\n' + advice);
    return;
  }

  // Отметка не зависит от результата PostZen: повтор Instagram не создаст копию в канале.
  writeJson('channel_success.json', { name: v.name, sent_at: Date.now() });
  const retry = readJson('channel_retry.json', null);
  if (retry && retry.name === v.name) writeJson('channel_retry.json', null);
}

async function publish(s, v) {
  let result;
  if (E('PUBLISH_PROVIDER').toLowerCase() !== 'postzen') {
    await notify('⚠️ В версии для GitHub публикация работает только через PostZen. Поставьте PUBLISH_PROVIDER=postzen.');
    result = { ok: false, error: 'PUBLISH_PROVIDER должен быть postzen' };
  } else {
    const auth = { Authorization: 'Bearer ' + E('POSTZEN_API_KEY') };
    const errMsg = e => '⚠️ PostZen не опубликовал ролик: ' + String(e.message || e).slice(0, 700);
    let reqs;
    try {
      const acc = await http(`${API.postzen}/v1/accounts`, { headers: auth, timeout: 60000 });
      reqs = runCode('PostZen: запрос', { input: acc, outputs: { 'Итоговый сценарий': s, 'Сборка видео': v } });
    } catch (e) {
      await notify(errMsg(e));
      result = { ok: false, error: errorText(e) };
    }
    if (reqs) {
      const rows = [], failed = [];
      for (const r of reqs) {
        try { rows.push(await http(`${API.postzen}/v1/posts`, { method: 'POST', headers: { ...auth, 'x-request-id': r.requestId }, body: r.body, timeout: 60000 })); }
        catch (e) { failed.push(r.platform + ': ' + e.message); await notify(errMsg(new Error(r.platform + ': ' + e.message))); }
      }
      if (!rows.length) result = { ok: false, error: failed.join('; ') || 'PostZen не принял ни одного запроса' };
      else {
        try {
          const sum = runCode('PostZen: итог', { inputs: rows, outputs: { 'PostZen: запрос': reqs[0] } })[0];
          const responseFailed = /⚠️ Не вышло:/.test(sum.summary);
          const hasFailures = failed.length > 0 || responseFailed;
          const failures = failed.length ? '\n⚠️ Требуют повтора: ' + failed.join('; ') : '';
          await notify((hasFailures ? '⚠️ ' : '✅ ') + sum.summary + ' через PostZen: ' + s.topic + '\nСтатус: ' + sum.status + sum.usage + failures);
          result = hasFailures
            ? { ok: false, error: [...failed, responseFailed ? sum.summary : ''].filter(Boolean).join('; ') }
            : true;
        } catch (e) { await notify(errMsg(e)); result = { ok: false, error: errorText(e) }; }
      }
    }
  }

  // Telegram не зависит от лимита или доступности PostZen. Отметка внутри
  // sendChannelCopy не даёт повторным попыткам создать дубликат сообщения.
  await sendChannelCopy(s, v);
  return result;
}

// ---------- команда generate: от расписания до сообщения «на одобрение» ----------
async function generate() {
  const manual = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' || E('FORCE_RUN') === 'true';
  const mode = manual ? 'test' : 'production';
  const outputs = {};
  // свежие данные для тем (если источник недоступен, бот работает без них)
  try { outputs['Тренды Wikipedia'] = await http(`${API.wiki}/api/rest_v1/metrics/pageviews/top/ru.wikipedia/all-access/${mkNow().minus({ days: 2 }).toFormat('yyyy/MM/dd')}`, { headers: { 'User-Agent': 'ReelsBot/1.0 (personal educational project)' }, timeout: 15000, tries: 2 }); } catch (e) { log('Wikipedia недоступна: ' + e.message.slice(0, 100)); outputs['Тренды Wikipedia'] = {}; }
  try { outputs['Свежие заголовки (RSS)'] = { data: await http(API.rss, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ReelsBot/1.0)' }, timeout: 20000, as: 'text' }) }; } catch (e) { log('RSS недоступен: ' + e.message.slice(0, 100)); outputs['Свежие заголовки (RSS)'] = { data: '' }; }
  const state = readJson('state.json', {});

  const prepItems = runCode('Подготовка запроса', { input: state, outputs, mode });
  if (!prepItems.length) { log('Сегодняшний ролик уже сделан (защита от повторов). Выходим.'); return; }
  const prep = prepItems[0]; outputs['Подготовка запроса'] = prep;
  log('Рубрика: ' + prep.rubric + (prep.mode === 'series' ? ' (серия ' + prep.episode + '/' + prep.total + ')' : ''));

  const M1 = E('GEMINI_MODEL', 'gemini-3.5-flash-lite'), MQ = E('GEMINI_QA_MODEL', M1), MF = E('GEMINI_FALLBACK_MODEL', 'gemini-3.5-flash-lite');
  const geminiDown = async (e) => { await notify('⚠️ Ролик не создан: Gemini не ответил (основная и запасная модели). ' + String(e.message || '').slice(0, 500) + '\n\nЕсли в тексте есть «quota» или «слишком много запросов», дневной лимит модели исчерпан: он сбрасывается около 11:00 по Москве. Если «high demand», запустите workflow позже.'); throw new Error('Gemini недоступен: ' + e.message); };

  // 1) сценарий (основная модель, затем запасная без схемы)
  let resp;
  try { resp = await gemini(M1, configureScriptBody(prep.body, M1)); } catch (e1) { log('Gemini (основная): ' + e1.message.slice(0, 200)); try { resp = await gemini(MF, configureScriptBody(prep.bodyPlain, MF)); } catch (e2) { await geminiDown(e2); } }
  // 2) разбор; если ответ заблокирован или нечитаем, просим переписать (до двух повторов)
  let parsed = null;
  for (let n = 0; n <= 2 && !parsed; n++) {
    try { parsed = runCode('Разбор сценария', { input: resp, outputs })[0]; }
    catch (e) {
      log('Разбор сценария: ' + e.message.slice(0, 300));
      const retry = runCode('Повтор сценария', { input: { error: e.message }, outputs, runIndex: n }); // после двух неудач бросает понятную ошибку
      const retryBody = configureScriptBody(retry[0].body, MF, /MAX_TOKENS/.test(e.message));
      try { resp = await gemini(MF, retryBody); } catch (e3) { await geminiDown(e3); }
    }
  }
  outputs['Разбор сценария'] = parsed;
  // 3) проверка фактов
  let qa;
  try { qa = await gemini(MQ, parsed.body); } catch (e1) { log('Gemini QA: ' + e1.message.slice(0, 200)); try { qa = await gemini(MF, parsed.bodyPlain); } catch (e2) { await geminiDown(e2); } }
  const fin = runCode('Итоговый сценарий', { input: qa, outputs })[0];
  outputs['Итоговый сценарий'] = fin;
  if (fin.risk !== 'low') { await notify('⚠️ Тема «' + fin.topic + '» отклонена фактчекером: ' + fin.issues); log('Тема отклонена: ' + fin.issues); return; }
  const deterministicIssues = findScriptFactIssues(fin);
  if (deterministicIssues.length) {
    const details = deterministicIssues.join('; ');
    await notify('⚠️ Тема «' + fin.topic + '» остановлена проверкой опорных фактов: ' + details + '\nРолик не собран и не опубликован.');
    log('Детерминированная проверка фактов отклонила сценарий: ' + details);
    return;
  }

  // 4) сборка видео
  const builder = await startBuilder();
  let v;
  try { v = await httpLong(builder + '/build', { method: 'POST', body: { scenes: fin.scenes, subject: fin.subject, state_update: fin.state_update, cover: fin.cover }, timeout: 1500000 }); }
  catch (e) { await notify('⚠️ Не удалось собрать видео: ' + e.message.slice(0, 600)); throw e; } finally { stopBuilder(); }
  outputs['Сборка видео'] = v;
  log('Видео готово: ' + v.video_url + ' | ' + (v.media_note || '') + ' | голос: ' + (v.tts_engine || '?'));
  const engineNames = { edge: 'основной (Microsoft)', gemini: 'запасной (Gemini)', piper: 'запасной (Piper)', silero: 'запасной (Silero)' };
  const voiceLine = 'Голос: ' + (engineNames[v.tts_engine] || v.tts_engine || 'неизвестен');
  if (v.tts_engine && v.tts_engine !== 'edge') {
    await notify('⚠️ Основной голос Microsoft не ответил — ролик озвучен запасным движком (' + v.tts_engine + '). Если звук роботный, отклоните: пересоберём, когда сервис восстановится.');
  }

  const sMin = { topic: fin.topic, caption: fin.caption, fullCaption: fin.fullCaption, engageText: fin.engageText };
  const vMin = { name: v.name, video_url: v.video_url, credits_text: v.credits_text || '', media_note: v.media_note || '' };

  if (E('PUBLISH_TO_INSTAGRAM') === 'false') {
    await tg('sendVideo', { chat_id: E('TELEGRAM_CHAT_ID'), video: v.video_url, supports_streaming: true, caption: ('Тема: ' + fin.topic + '\n' + voiceLine + '\n\n' + fin.fullCaption).slice(0, 1000) }, { tries: 3, wait: 8000, timeout: 180000 });
    await notify(fin.engageText);
    await deleteVideo(v.name);
    return;
  }
  if (E('REQUIRE_APPROVAL') === 'false') {
    const published = await attemptPublication({
      pending: { message_id: 0, created: Date.now(), status: 'awaiting_approval', attempts: 0, s: sMin, v: vMin },
      store, publish, notify,
    });
    if (published) await notify(fin.engageText);
    return;
  }

  // Видео собрано и лежит в Supabase — отправка в Telegram не должна валить весь запуск
  // из-за одного таймаута: 3 попытки с паузами 8 секунд, на попытку 3 минуты.
  const sent = await tg('sendVideo', { chat_id: E('TELEGRAM_CHAT_ID'), video: v.video_url, supports_streaming: true,
    caption: ('Тема: ' + fin.topic + '\n' + (v.media_note || '') + '\n' + voiceLine + '\n\n' + fin.caption).slice(0, 1000),
    reply_markup: { inline_keyboard: [[{ text: '✅ Опубликовать', callback_data: 'approve' }, { text: '❌ Отклонить', callback_data: 'reject' }]] } },
    { tries: 3, wait: 8000, timeout: 180000 });
  await notify(fin.engageText);
  writeJson('pending.json', {
    message_id: sent.result.message_id,
    created: Date.now(),
    status: 'awaiting_approval',
    attempts: 0,
    last_update_id: 0,
    s: sMin,
    v: vMin,
  });
  log('Отправлено на одобрение, message_id=' + sent.result.message_id);
}

// ---------- команда poll: проверка ответа в Telegram и публикация ----------
function telegramUpdatesQuery(lastUpdateId) {
  const cursor = Number(lastUpdateId) || 0;
  return new URLSearchParams({
    // Отрицательный offset подтверждает и навсегда удаляет более ранние updates.
    // С нулевым/положительным курсором ничего не теряется между запусками Actions.
    offset: String(cursor > 0 ? cursor + 1 : 0),
    limit: '100',
    timeout: '0',
    allowed_updates: JSON.stringify(['message', 'callback_query']),
  });
}

async function poll(dependencies = {}) {
  const request = dependencies.http || http;
  const stateStore = dependencies.store || store;
  const telegram = dependencies.tg || tg;
  const publisher = dependencies.publish || publish;
  const notifier = dependencies.notify || notify;
  const removeVideo = dependencies.deleteVideo || deleteVideo;
  const { readJson: read, writeJson: write } = stateStore;

  // Досылка дубля в канал разрешена после явного 429. При потере ответа
  // задание и видео сохраняются, но повтор вслепую блокируется до сверки.
  const channelRetry = read('channel_retry.json', null);
  const channelSuccess = read('channel_success.json', null);
  let channelRetryPending = false;
  if (channelRetry && channelRetry.video_url) {
    if (channelSuccess && channelSuccess.name === channelRetry.name) {
      // Прямая отправка уже подтверждена: старое задание повтора только удаляем.
      write('channel_retry.json', null);
    } else if (['unknown', 'blocked'].includes(channelRetry.status)) {
      channelRetryPending = true;
      log('Telegram-канал: автоматический повтор ' + channelRetry.name + ' остановлен (' + channelRetry.status + '), нужна сверка с каналом.');
    } else {
      let sent = false;
      try {
        await telegram('sendVideo', { chat_id: E('TELEGRAM_CHANNEL_ID'), video: channelRetry.video_url, supports_streaming: true, caption: channelRetry.caption || '' }, { tries: 1, timeout: 120000 });
        sent = true;
      } catch (error) {
        const status = telegramRetryStatus(error);
        const attempts = (Number(channelRetry.attempts) || 0) + 1;
        if (status !== 'retryable') {
          write('channel_retry.json', { ...channelRetry, attempts, status, last_error: String(error.message).slice(0, 300) });
          channelRetryPending = true;
          await notifier('⚠️ Результат повторной отправки в Telegram-канал не подтверждён. Автоматические попытки остановлены до сверки с каналом: ' + String(error.message).slice(0, 200));
        } else if (attempts >= 12) {
          write('channel_retry.json', null);
          await notifier('⚠️ Дубль в Telegram-канал не ушёл за 12 попыток: ' + String(error.message).slice(0, 200) + '\nЗадание снято. При необходимости отправьте видео в канал вручную.');
        } else {
          write('channel_retry.json', { ...channelRetry, attempts, status, last_error: String(error.message).slice(0, 300) });
          channelRetryPending = true;
          log('Дубль в канал снова не ушёл (попытка ' + attempts + '/12): ' + error.message);
        }
      }
      if (sent) {
        write('channel_success.json', { name: channelRetry.name, sent_at: Date.now() });
        write('channel_retry.json', null);
        await notifier('✅ Дубль ролика дослан в Telegram-канал после прошлого сбоя.');
      }
    }
  }

  // отложенное удаление видео (PostZen забирает файл не мгновенно).
  // Видео с недоставленным дублем в канал не удаляем: оно нужно для повторной отправки.
  const cl = read('cleanup.json', []);
  const keep = [];
  for (const c of cl) {
    const keepForChannel = channelRetryPending && channelRetry && c.name === channelRetry.name;
    if (Date.now() >= c.after && !keepForChannel) await removeVideo(c.name); else keep.push(c);
  }
  if (keep.length !== cl.length) write('cleanup.json', keep);

  const p = read('pending.json', {});
  if (!p.message_id) {
    if (p.s && p.v && ['publishing', 'publication_failed'].includes(p.status)) {
      log('Повторяем автоматическую публикацию после прошлого сбоя.');
      await attemptPublication({ pending: p, store: stateStore, publish: publisher, notify: notifier });
    } else log('Нет роликов, ожидающих одобрения.');
    return;
  }
  const previousUpdateId = Number(p.last_update_id) || 0;
  const upd = await request(`${API.telegram}/bot${E('TELEGRAM_BOT_TOKEN')}/getUpdates?${telegramUpdatesQuery(previousUpdateId)}`, { timeout: 30000, tries: 2 });
  const allUpdates = Array.isArray(upd.result) ? upd.result : [];
  const lastUpdateId = allUpdates.reduce((maximum, item) => Math.max(maximum, Number(item.update_id) || 0), previousUpdateId);
  // После сбоя старый callback не должен запускать публикацию на каждом poll.
  upd.result = allUpdates.filter(item => (Number(item.update_id) || 0) > previousUpdateId);
  const callbacks = upd.result.filter(item => item.callback_query).map(item => ({ ...item.callback_query, update_id: item.update_id }));
  log(`Telegram: новых событий=${upd.result.length}, нажатий=${callbacks.length}; ожидается message_id=${p.message_id}.`);
  for (const callback of callbacks) {
    const message = callback.message || {};
    const current = Number(message.message_id) === Number(p.message_id);
    const sameChat = String(message.chat && message.chat.id) === E('TELEGRAM_CHAT_ID');
    log(`Callback update_id=${callback.update_id || 'не указан'}, data=${callback.data || 'нет'}, message_id=${message.message_id || 'нет'}, текущий=${current ? 'да' : 'нет'}, чат совпадает=${sameChat ? 'да' : 'нет'}.`);
  }

  let decision = runCode('Разбор ответа', { input: upd, outputs: { 'Telegram: на одобрение': { result: { message_id: p.message_id } } } })[0].decision;
  // Ожидание владельца — не отказ и не сбой. Ролик удаляется только после явного reject.
  if (!decision) {
    // Старые кнопки не одобряют новый ролик, но пользователь получает понятный ответ.
    for (const callback of callbacks) {
      const message = callback.message || {};
      const current = Number(message.message_id) === Number(p.message_id);
      const sameChat = String(message.chat && message.chat.id) === E('TELEGRAM_CHAT_ID');
      if (!current && sameChat) {
        try {
          await telegram('answerCallbackQuery', {
            callback_query_id: callback.id,
            text: 'Эта кнопка от другого ролика. Нажмите кнопку под последним видео.',
            show_alert: true,
          });
        } catch (error) { log('Не удалось ответить на старый callback: ' + error.message); }
      }
    }
    // Курсор сохраняем даже без решения: старые события не копятся и не маскируют новые.
    if (lastUpdateId > previousUpdateId) write('pending.json', { ...p, last_update_id: lastUpdateId });
    log(p.status === 'publication_failed' ? 'Жду повторного решения после ошибки публикации.' : 'Подходящего решения в полученных событиях нет.');
    return;
  }
  log('Решение: ' + decision);
  const matchedCallback = callbacks.find(callback => {
    const message = callback.message || {};
    const expected = decision === 'approve' ? 'approve' : 'reject';
    return Number(message.message_id) === Number(p.message_id)
      && String(message.chat && message.chat.id) === E('TELEGRAM_CHAT_ID')
      && callback.data === expected;
  });
  if (matchedCallback) {
    try {
      await telegram('answerCallbackQuery', {
        callback_query_id: matchedCallback.id,
        text: decision === 'approve' ? 'Одобрение принято. Начинаю публикацию…' : 'Ролик отклонён.',
      });
    } catch (error) { log('Не удалось подтвердить callback: ' + error.message); }
  }
  if (decision === 'approve') {
    await notifier('✅ Одобрение получено. Начинаю публикацию ролика…');
    await attemptPublication({ pending: p, store: stateStore, publish: publisher, notify: notifier, lastUpdateId });
  } else {
    write('pending.json', {});
    await removeVideo(p.v.name);
    await notifier('Ролик отклонён и не будет опубликован.');
  }
}

// ---------- команда check: нужен ли запуск сегодня (чтобы не тратить минуты на установку) ----------
function isStaleScheduledRun(ms = Date.now(), eventName = process.env.GITHUB_EVENT_NAME) {
  if (eventName !== 'schedule') return false;
  const mskDay = mkNow(ms).toFormat('yyyy-MM-dd');
  const utcDay = new Date(ms).toISOString().slice(0, 10);
  return mskDay !== utcDay;
}

function check() {
  const manual = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' || E('FORCE_RUN') === 'true';
  const st = readJson('state.json', {});
  const today = mkNow().toFormat('yyyy-MM-dd');
  const staleSchedule = isStaleScheduledRun();
  const skip = staleSchedule || (!manual && st.last_date === today);
  if (staleSchedule) log('Запоздавший scheduled-запуск пришёл после полуночи МСК: новый день не занимаем, ждём точный внешний запуск.');
  else log(skip ? 'Ролик за сегодня уже сделан, пропускаем.' : 'Нужно делать ролик.');
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'skip=' + (skip ? 'true' : 'false') + '\n');
}

async function main() {
  const cmd = process.argv[2];
  try {
    if (cmd === 'generate') await generate();
    else if (cmd === 'poll') await poll();
    else if (cmd === 'check') check();
    else { console.log('Использование: node bot/runner.js generate|poll|check'); process.exitCode = 2; }
  } catch (e) {
    console.error('ОШИБКА: ' + (e && e.stack || e));
    if (!/Gemini недоступен/.test(String(e && e.message))) await notify('⚠️ Бот остановился с ошибкой: ' + String(e && e.message || e).slice(0, 700));
    process.exitCode = 1;
  } finally { stopBuilder(); }
}

if (require.main === module) main();

module.exports = { publish, poll, httpLong, errorDetails, configureScriptBody, telegramUpdatesQuery, telegramRetryStatus, isStaleScheduledRun };
