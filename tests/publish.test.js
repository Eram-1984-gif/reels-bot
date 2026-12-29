'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reels-publish-state-'));
process.env.STATE_DIR = stateDir;
process.env.PUBLISH_PROVIDER = 'postzen';
process.env.POSTZEN_API_KEY = 'test-postzen-key';
process.env.TELEGRAM_BOT_TOKEN = 'test-telegram-token';
process.env.TELEGRAM_CHAT_ID = '12345';
process.env.TELEGRAM_CHANNEL_ID = '-10012345';
delete process.env.PUBLISH_TIKTOK;
delete process.env.PUBLISH_YOUTUBE;

const { publish } = require('../bot/runner');
const { createStateStore } = require('../bot/publication-state');

const stateStore = createStateStore(stateDir);
function resetState() {
  stateStore.writeJson('channel_success.json', null);
  stateStore.writeJson('channel_retry.json', null);
}
test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const scenario = { topic: 'Тест', fullCaption: 'Описание' };
const video = { name: 'test.mp4', video_url: 'https://example.invalid/test.mp4', credits_text: '' };
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

function telegramResponse(url) {
  if (url.includes('api.telegram.org')) return jsonResponse({ ok: true, result: { message_id: 1 } });
  return null;
}

test('PostZen отклонил запрос: ошибка сохраняется, но видео уходит в Telegram-канал', async t => {
  resetState();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    calls.push({ url: String(url), options });
    const tg = telegramResponse(String(url));
    if (tg) return tg;
    if (String(url).endsWith('/v1/accounts')) {
      return jsonResponse({ accounts: [{ _id: 'instagram-1', platform: 'instagram' }] });
    }
    if (String(url).endsWith('/v1/posts')) return jsonResponse({ error: 'quota exceeded' }, 429);
    throw new Error('Неожиданный сетевой запрос: ' + url);
  });

  const result = await publish(scenario, video);
  assert.equal(result.ok, false);
  assert.match(result.error, /429/);
  assert.equal(calls.filter(call => call.url.includes('/sendVideo')).length, 1);
  assert.equal(stateStore.readJson('channel_success.json', null).name, video.name);
});

test('успех PostZen: Telegram-канал вызывается после публикации с тем же media URL', async t => {
  resetState();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    calls.push({ url: String(url), options });
    const tg = telegramResponse(String(url));
    if (tg) return tg;
    if (String(url).endsWith('/v1/accounts')) {
      return jsonResponse({ accounts: [{ _id: 'instagram-1', platform: 'instagram' }] });
    }
    if (String(url).endsWith('/v1/posts')) {
      assert.equal(options.headers['x-request-id'], 'reels-test.mp4-instagram');
      return jsonResponse({ post: { _id: 'post-1', status: 'published', platforms: [{ platform: 'instagram', status: 'published' }] } });
    }
    throw new Error('Неожиданный сетевой запрос: ' + url);
  });

  const result = await publish(scenario, video);
  assert.equal(result, true);
  const postIndex = calls.findIndex(call => call.url.endsWith('/v1/posts'));
  const channelIndex = calls.findIndex(call => call.url.includes('/sendVideo'));
  assert.ok(postIndex >= 0 && channelIndex > postIndex);
  const channelBody = JSON.parse(calls[channelIndex].options.body);
  assert.equal(channelBody.video, video.video_url);
});

test('частичный сбой площадок: задание незавершено, но Telegram-канал получает видео', async t => {
  resetState();
  process.env.PUBLISH_TIKTOK = 'true';
  t.after(() => { delete process.env.PUBLISH_TIKTOK; });
  const requestIds = [];
  const calls = [];
  let postNumber = 0;
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    calls.push(String(url));
    const tg = telegramResponse(String(url));
    if (tg) return tg;
    if (String(url).endsWith('/v1/accounts')) {
      return jsonResponse({ accounts: [
        { _id: 'instagram-1', platform: 'instagram' },
        { _id: 'tiktok-1', platform: 'tiktok' },
      ] });
    }
    if (String(url).endsWith('/v1/posts')) {
      requestIds.push(options.headers['x-request-id']);
      postNumber += 1;
      if (postNumber === 1) return jsonResponse({ post: { _id: 'post-1', status: 'published', platforms: [{ platform: 'instagram', status: 'published' }] } });
      return jsonResponse({ error: 'temporary failure' }, 503);
    }
    throw new Error('Неожиданный сетевой запрос: ' + url);
  });

  const result = await publish(scenario, video);
  assert.equal(result.ok, false);
  assert.match(result.error, /tiktok: 503/);
  assert.deepEqual(requestIds, ['reels-test.mp4-instagram', 'reels-test.mp4-tiktok']);
  assert.equal(calls.filter(url => url.includes('/sendVideo')).length, 1);
});

test('повтор после лимита PostZen не создаёт второй ролик в Telegram-канале', async t => {
  resetState();
  let telegramVideos = 0;
  let postzenPosts = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    const tg = telegramResponse(String(url));
    if (tg) {
      if (String(url).includes('/sendVideo')) telegramVideos += 1;
      return tg;
    }
    if (String(url).endsWith('/v1/accounts')) {
      return jsonResponse({ accounts: [{ _id: 'instagram-1', platform: 'instagram' }] });
    }
    if (String(url).endsWith('/v1/posts')) {
      postzenPosts += 1;
      return jsonResponse({ error: 'PLAN_LIMIT' }, 402);
    }
    throw new Error('Неожиданный сетевой запрос: ' + url);
  });

  const first = await publish(scenario, video);
  const second = await publish(scenario, video);
  assert.equal(first.ok, false);
  assert.equal(second.ok, false);
  assert.match(first.error, /402/);
  assert.equal(postzenPosts, 2);
  assert.equal(telegramVideos, 1);
  assert.equal(stateStore.readJson('channel_success.json', null).name, video.name);
});


test('потерянный ответ Telegram блокирует повторную отправку того же видео', async t => {
  resetState();
  let telegramVideos = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    const value = String(url);
    if (value.includes('/sendVideo')) {
      telegramVideos += 1;
      throw new Error('socket disconnected after request');
    }
    if (value.includes('api.telegram.org')) return jsonResponse({ ok: true, result: { message_id: 1 } });
    if (value.endsWith('/v1/accounts')) {
      return jsonResponse({ accounts: [{ _id: 'instagram-1', platform: 'instagram' }] });
    }
    if (value.endsWith('/v1/posts')) {
      return jsonResponse({ post: { _id: 'post-1', status: 'published', platforms: [{ platform: 'instagram', status: 'published' }] } });
    }
    throw new Error('Неожиданный сетевой запрос: ' + value);
  });

  await publish(scenario, video);
  await publish(scenario, video);

  assert.equal(telegramVideos, 1);
  const retry = stateStore.readJson('channel_retry.json', null);
  assert.equal(retry.status, 'unknown');
  assert.match(retry.last_error, /socket disconnected/);
  assert.equal(stateStore.readJson('channel_success.json', null), null);
});
