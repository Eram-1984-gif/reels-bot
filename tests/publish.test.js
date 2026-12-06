'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.PUBLISH_PROVIDER = 'postzen';
process.env.POSTZEN_API_KEY = 'test-postzen-key';
process.env.TELEGRAM_BOT_TOKEN = 'test-telegram-token';
process.env.TELEGRAM_CHAT_ID = '12345';
process.env.TELEGRAM_CHANNEL_ID = '-10012345';
delete process.env.PUBLISH_TIKTOK;
delete process.env.PUBLISH_YOUTUBE;

const { publish } = require('../bot/runner');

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

test('PostZen отклонил запрос: ошибка возвращается, видео в канал не дублируется', async t => {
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
  assert.equal(calls.some(call => call.url.includes('/sendVideo')), false);
});

test('успех PostZen: Telegram-канал вызывается после публикации с тем же media URL', async t => {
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

test('частичный сбой площадок: задание считается незавершённым, канал не дублируется', async t => {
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
  assert.equal(calls.some(url => url.includes('/sendVideo')), false);
});
