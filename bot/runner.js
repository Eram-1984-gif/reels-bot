'use strict';
// Бот на GitHub Actions. Команды: node bot/runner.js generate | poll
// Логика сценария (Code-узлы) берётся из workflow.json без изменений: те же правила, что проверялись в n8n.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const STATE_DIR = process.env.STATE_DIR || path.join(ROOT, 'state');
const { createStateStore, attemptPublication, errorText } = require('./publication-state');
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
      if (!res.ok) throw new Error(res.status + ' - ' + text.slice(0, 500));
      if (as === 'text') return text;
      try { return JSON.parse(text); } catch (e) { return text ? { data: text } : {}; }
    } catch (e) { last = e; if (i < tries) await sleep(wait); }
  }
  throw last;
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

// ---------- публикация (PostZen + канал Telegram) ----------
async function publish(s, v) {
  if (E('PUBLISH_PROVIDER').toLowerCase() !== 'postzen') {
    await notify('⚠️ В версии для GitHub публикация работает только через PostZen. Поставьте PUBLISH_PROVIDER=postzen.');
    return { ok: false, error: 'PUBLISH_PROVIDER должен быть postzen' };
  }
  const auth = { Authorization: 'Bearer ' + E('POSTZEN_API_KEY') };
  const errMsg = e => '⚠️ PostZen не опубликовал ролик: ' + String(e.message || e).slice(0, 700);
  let reqs;
  try {
    const acc = await http(`${API.postzen}/v1/accounts`, { headers: auth, timeout: 60000 });
    reqs = runCode('PostZen: запрос', { input: acc, outputs: { 'Итоговый сценарий': s, 'Сборка видео': v } });
  } catch (e) { await notify(errMsg(e)); return { ok: false, error: errorText(e) }; }
  const rows = [], failed = [];
  for (const r of reqs) {
    try { rows.push(await http(`${API.postzen}/v1/posts`, { method: 'POST', headers: { ...auth, 'x-request-id': r.requestId }, body: r.body, timeout: 60000 })); }
    catch (e) { failed.push(r.platform + ': ' + e.message); await notify(errMsg(new Error(r.platform + ': ' + e.message))); }
  }
  if (!rows.length) return { ok: false, error: failed.join('; ') || 'PostZen не принял ни одного запроса' };
  try {
    const sum = runCode('PostZen: итог', { inputs: rows, outputs: { 'PostZen: запрос': reqs[0] } })[0];
    const responseFailed = /⚠️ Не вышло:/.test(sum.summary);
    const hasFailures = failed.length > 0 || responseFailed;
    const failures = failed.length ? '\n⚠️ Требуют повтора: ' + failed.join('; ') : '';
    await notify((hasFailures ? '⚠️ ' : '✅ ') + sum.summary + ' через PostZen: ' + s.topic + '\nСтатус: ' + sum.status + sum.usage + failures);
    if (hasFailures) return { ok: false, error: [...failed, responseFailed ? sum.summary : ''].filter(Boolean).join('; ') };
    // Канал дублируем только после успеха PostZen, иначе повтор создаст копии сообщений.
    if (E('TELEGRAM_CHANNEL_ID')) {
      try {
        await tg('sendVideo', { chat_id: E('TELEGRAM_CHANNEL_ID'), video: v.video_url, supports_streaming: true, caption: ((s.fullCaption || '') + (v.credits_text ? '\n\n' + v.credits_text : '')).slice(0, 1020) });
      } catch (e) { await notify('⚠️ Не удалось продублировать ролик в Telegram-канал: ' + e.message.slice(0, 300)); }
    }
    return true;
  } catch (e) { await notify(errMsg(e)); return { ok: false, error: errorText(e) }; }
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
  try { resp = await gemini(M1, prep.body); } catch (e1) { log('Gemini (основная): ' + e1.message.slice(0, 200)); try { resp = await gemini(MF, prep.bodyPlain); } catch (e2) { await geminiDown(e2); } }
  // 2) разбор; если ответ заблокирован или нечитаем, просим переписать (до двух повторов)
  let parsed = null;
  for (let n = 0; n <= 2 && !parsed; n++) {
    try { parsed = runCode('Разбор сценария', { input: resp, outputs })[0]; }
    catch (e) {
      log('Разбор сценария: ' + e.message.slice(0, 300));
      const retry = runCode('Повтор сценария', { input: { error: e.message }, outputs, runIndex: n }); // после двух неудач бросает понятную ошибку
      try { resp = await gemini(MF, retry[0].body); } catch (e3) { await geminiDown(e3); }
    }
  }
  outputs['Разбор сценария'] = parsed;
  // 3) проверка фактов
  let qa;
  try { qa = await gemini(MQ, parsed.body); } catch (e1) { log('Gemini QA: ' + e1.message.slice(0, 200)); try { qa = await gemini(MF, parsed.bodyPlain); } catch (e2) { await geminiDown(e2); } }
  const fin = runCode('Итоговый сценарий', { input: qa, outputs })[0];
  outputs['Итоговый сценарий'] = fin;
  if (fin.risk !== 'low') { await notify('⚠️ Тема «' + fin.topic + '» отклонена фактчекером: ' + fin.issues); log('Тема отклонена: ' + fin.issues); return; }

  // 4) сборка видео
  const builder = await startBuilder();
  let v;
  try { v = await http(builder + '/build', { method: 'POST', body: { scenes: fin.scenes, subject: fin.subject, state_update: fin.state_update, cover: fin.cover }, timeout: 900000 }); }
  catch (e) { await notify('⚠️ Не удалось собрать видео: ' + e.message.slice(0, 600)); throw e; } finally { stopBuilder(); }
  outputs['Сборка видео'] = v;
  log('Видео готово: ' + v.video_url + ' | ' + (v.media_note || ''));

  const sMin = { topic: fin.topic, caption: fin.caption, fullCaption: fin.fullCaption, engageText: fin.engageText };
  const vMin = { name: v.name, video_url: v.video_url, credits_text: v.credits_text || '', media_note: v.media_note || '' };

  if (E('PUBLISH_TO_INSTAGRAM') === 'false') {
    await tg('sendVideo', { chat_id: E('TELEGRAM_CHAT_ID'), video: v.video_url, supports_streaming: true, caption: ('Тема: ' + fin.topic + '\n\n' + fin.fullCaption).slice(0, 1000) });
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

  const sent = await tg('sendVideo', { chat_id: E('TELEGRAM_CHAT_ID'), video: v.video_url, supports_streaming: true,
    caption: ('Тема: ' + fin.topic + '\n' + (v.media_note || '') + '\n\n' + fin.caption).slice(0, 1000),
    reply_markup: { inline_keyboard: [[{ text: '✅ Опубликовать', callback_data: 'approve' }, { text: '❌ Отклонить', callback_data: 'reject' }]] } });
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
async function poll() {
  // отложенное удаление видео (PostZen забирает файл не мгновенно)
  const cl = readJson('cleanup.json', []);
  const keep = [];
  for (const c of cl) { if (Date.now() >= c.after) await deleteVideo(c.name); else keep.push(c); }
  if (keep.length !== cl.length) writeJson('cleanup.json', keep);

  const p = readJson('pending.json', {});
  if (!p.message_id) {
    if (p.s && p.v && ['publishing', 'publication_failed'].includes(p.status)) {
      log('Повторяем автоматическую публикацию после прошлого сбоя.');
      await attemptPublication({ pending: p, store, publish, notify });
    } else log('Нет роликов, ожидающих одобрения.');
    return;
  }
  const upd = await http(`${API.telegram}/bot${E('TELEGRAM_BOT_TOKEN')}/getUpdates?offset=-30&limit=30&timeout=0&allowed_updates=${encodeURIComponent('["message","callback_query"]')}`, { timeout: 30000, tries: 2 });
  const allUpdates = Array.isArray(upd.result) ? upd.result : [];
  const lastUpdateId = allUpdates.reduce((maximum, item) => Math.max(maximum, Number(item.update_id) || 0), Number(p.last_update_id) || 0);
  // После сбоя старый callback не должен запускать публикацию на каждом poll.
  upd.result = allUpdates.filter(item => (Number(item.update_id) || 0) > (Number(p.last_update_id) || 0));
  let decision = runCode('Разбор ответа', { input: upd, outputs: { 'Telegram: на одобрение': { result: { message_id: p.message_id } } } })[0].decision;
  const limitMin = Number(E('APPROVAL_TIMEOUT_MIN')) || 360;
  const canExpire = !['publishing', 'publication_failed'].includes(p.status);
  if (!decision && canExpire && Date.now() - p.created > limitMin * 60e3) decision = 'timeout';
  if (!decision) {
    log(p.status === 'publication_failed' ? 'Жду повторного решения после ошибки публикации.' : 'Решения пока нет.');
    return;
  }
  log('Решение: ' + decision);
  if (decision === 'approve') {
    await attemptPublication({ pending: p, store, publish, notify, lastUpdateId });
  } else {
    writeJson('pending.json', {});
    await deleteVideo(p.v.name);
    await notify('Ролик не опубликован (отклонён или не было ответа вовремя).');
  }
}

// ---------- команда check: нужен ли запуск сегодня (чтобы не тратить минуты на установку) ----------
function check() {
  const manual = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' || E('FORCE_RUN') === 'true';
  const st = readJson('state.json', {});
  const today = mkNow().toFormat('yyyy-MM-dd');
  const skip = !manual && st.last_date === today;
  log(skip ? 'Ролик за сегодня уже сделан, пропускаем.' : 'Нужно делать ролик.');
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

module.exports = { publish };
