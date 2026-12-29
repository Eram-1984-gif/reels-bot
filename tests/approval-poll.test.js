const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.TELEGRAM_CHAT_ID = '12345';
process.env.POSTZEN_TOKEN = 'test-token';
process.env.STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'reels-approval-module-'));

const { poll, telegramUpdatesQuery, telegramRetryStatus, isStaleScheduledRun } = require('../bot/runner.js');
const { createStateStore } = require('../bot/publication-state.js');

function makeStore(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reels-approval-state-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const store = createStateStore(stateDir);
  store.writeJson('pending.json', {
    s: { title: 'Тестовый ролик' },
    v: { name: 'test.mp4', url: 'https://cdn.example/test.mp4' },
    message_id: 142,
    created: Date.now(),
    status: 'awaiting_approval',
    attempts: 0,
    last_update_id: 0,
  });
  return { store, stateDir };
}

function callback(updateId, messageId, data = 'approve') {
  return {
    update_id: updateId,
    callback_query: {
      id: `callback-${updateId}`,
      data,
      message: { message_id: messageId, chat: { id: 12345 } },
    },
  };
}

test('cursor: первый запрос не отбрасывает updates, следующий продолжает после сохранённого id', () => {
  assert.equal(telegramUpdatesQuery(0).get('offset'), '0');
  assert.equal(telegramUpdatesQuery(500).get('offset'), '501');
  assert.equal(telegramUpdatesQuery(500).get('limit'), '100');
  assert.deepEqual(JSON.parse(telegramUpdatesQuery(500).get('allowed_updates')), ['message', 'callback_query']);
});

test('schedule: запуск после полуночи МСК не занимает следующий день', () => {
  // Фактический run 52392336635: 28.12 21:46 UTC = 29.12 00:46 МСК.
  const delayed = Date.UTC(2026, 11, 28, 21, 46, 20);
  assert.equal(isStaleScheduledRun(delayed, 'schedule'), true);
  assert.equal(isStaleScheduledRun(delayed, 'repository_dispatch'), false);
  assert.equal(isStaleScheduledRun(delayed, 'workflow_dispatch'), false);
  assert.equal(isStaleScheduledRun(Date.UTC(2026, 11, 29, 12, 0), 'schedule'), false);
});

test('poll: callback старого сообщения не публикует текущий ролик и сохраняет cursor', async t => {
  const { store, stateDir } = makeStore(t);
  const urls = [];
  const answers = [];
  let publishes = 0;
  const request = async url => {
    urls.push(url);
    return { ok: true, result: urls.length === 1 ? [callback(500, 141)] : [] };
  };
  const dependencies = {
    http: request,
    store,
    tg: async (method, body) => { answers.push({ method, body }); return { ok: true }; },
    publish: async () => { publishes++; return true; },
    notify: async () => {},
    deleteVideo: async () => {},
  };

  await poll(dependencies);
  let pending = store.readJson('pending.json', {});
  assert.equal(publishes, 0);
  assert.equal(pending.status, 'awaiting_approval');
  assert.equal(pending.attempts, 0);
  assert.equal(pending.last_update_id, 500);
  assert.equal(new URL(urls[0]).searchParams.get('offset'), '0');
  assert.equal(answers.length, 1);
  assert.equal(answers[0].method, 'answerCallbackQuery');
  assert.equal(answers[0].body.show_alert, true);

  await poll(dependencies);
  pending = store.readJson('pending.json', {});
  assert.equal(new URL(urls[1]).searchParams.get('offset'), '501');
  assert.equal(pending.last_update_id, 500);
  assert.equal(publishes, 0);
  assert.equal(fs.existsSync(path.join(stateDir, 'pending.json')), true);
});

test('poll: approve текущего сообщения подтверждается и запускает публикацию', async t => {
  const { store } = makeStore(t);
  const answers = [];
  const messages = [];
  let publishes = 0;

  await poll({
    http: async () => ({ ok: true, result: [callback(501, 142)] }),
    store,
    tg: async (method, body) => { answers.push({ method, body }); return { ok: true }; },
    publish: async () => {
      publishes++;
      const saved = store.readJson('pending.json', {});
      assert.equal(saved.status, 'publishing');
      assert.equal(saved.last_update_id, 501);
      return true;
    },
    notify: async message => { messages.push(message); },
    deleteVideo: async () => {},
  });

  assert.equal(publishes, 1);
  assert.deepEqual(store.readJson('pending.json', {}), {});
  assert.equal(answers.length, 1);
  assert.equal(answers[0].method, 'answerCallbackQuery');
  assert.match(answers[0].body.text, /Одобрение принято/);
  assert.match(messages[0], /Одобрение получено/);
});

test('poll: callback другого чата игнорируется без ответа и публикации', async t => {
  const { store } = makeStore(t);
  const foreign = callback(502, 142);
  foreign.callback_query.message.chat.id = 999;
  let publishes = 0;
  let telegramCalls = 0;

  await poll({
    http: async () => ({ ok: true, result: [foreign] }),
    store,
    tg: async () => { telegramCalls++; return { ok: true }; },
    publish: async () => { publishes++; return true; },
    notify: async () => {},
    deleteVideo: async () => {},
  });

  assert.equal(publishes, 0);
  assert.equal(telegramCalls, 0);
  assert.equal(store.readJson('pending.json', {}).last_update_id, 502);
});

test('poll: ожидание дольше шести часов не удаляет неодобренный ролик', async t => {
  const { store } = makeStore(t);
  const pending = store.readJson('pending.json', {});
  store.writeJson('pending.json', { ...pending, created: Date.now() - 7 * 60 * 60 * 1000 });
  let deletions = 0;
  let publishes = 0;

  await poll({
    http: async () => ({ ok: true, result: [] }),
    store,
    tg: async () => ({ ok: true }),
    publish: async () => { publishes++; return true; },
    notify: async () => {},
    deleteVideo: async () => { deletions++; },
  });

  assert.equal(deletions, 0);
  assert.equal(publishes, 0);
  assert.equal(store.readJson('pending.json', {}).status, 'awaiting_approval');
  assert.equal(store.readJson('pending.json', {}).message_id, 142);
});

test('poll: успешная досылка в канал сохраняет отметку против повторов', async t => {
  const { store } = makeStore(t);
  store.writeJson('channel_success.json', null);
  store.writeJson('channel_retry.json', {
    name: 'test.mp4',
    video_url: 'https://cdn.example/test.mp4',
    caption: 'Описание',
    attempts: 1,
  });
  let channelVideos = 0;

  await poll({
    http: async () => ({ ok: true, result: [] }),
    store,
    tg: async method => {
      if (method === 'sendVideo') channelVideos += 1;
      return { ok: true };
    },
    publish: async () => { throw new Error('PostZen не должен вызываться без нового одобрения'); },
    notify: async () => {},
    deleteVideo: async () => {},
  });

  assert.equal(channelVideos, 1);
  assert.equal(store.readJson('channel_retry.json', null), null);
  assert.equal(store.readJson('channel_success.json', null).name, 'test.mp4');
});

test('poll: подтверждённый ролик не отправляется повторно из старого channel_retry', async t => {
  const { store } = makeStore(t);
  store.writeJson('channel_success.json', { name: 'test.mp4', sent_at: 1000 });
  store.writeJson('channel_retry.json', {
    name: 'test.mp4',
    video_url: 'https://cdn.example/test.mp4',
    caption: 'Описание',
    attempts: 1,
  });
  let channelVideos = 0;

  await poll({
    http: async () => ({ ok: true, result: [] }),
    store,
    tg: async method => {
      if (method === 'sendVideo') channelVideos += 1;
      return { ok: true };
    },
    publish: async () => true,
    notify: async () => {},
    deleteVideo: async () => {},
  });

  assert.equal(channelVideos, 0);
  assert.equal(store.readJson('channel_retry.json', null), null);
});


test('Telegram retry: только явный 429 разрешает автоматический повтор', () => {
  assert.equal(telegramRetryStatus(Object.assign(new Error('rate'), { httpStatus: 429 })), 'retryable');
  assert.equal(telegramRetryStatus(Object.assign(new Error('forbidden'), { httpStatus: 403 })), 'blocked');
  assert.equal(telegramRetryStatus(Object.assign(new Error('server'), { httpStatus: 503 })), 'unknown');
  assert.equal(telegramRetryStatus(new Error('response lost')), 'unknown');
});

test('poll: неизвестный результат Telegram не повторяется и видео сохраняется', async t => {
  const { store } = makeStore(t);
  store.writeJson('channel_retry.json', {
    name: 'test.mp4', video_url: 'https://cdn.example/test.mp4',
    caption: 'Описание', status: 'unknown', attempts: 0,
  });
  store.writeJson('cleanup.json', [{ name: 'test.mp4', after: 0 }]);
  let sends = 0;
  let deletions = 0;

  await poll({
    http: async () => ({ ok: true, result: [] }),
    store,
    tg: async () => { sends += 1; return { ok: true }; },
    publish: async () => true,
    notify: async () => {},
    deleteVideo: async () => { deletions += 1; },
  });

  assert.equal(sends, 0);
  assert.equal(deletions, 0);
  assert.equal(store.readJson('channel_retry.json').status, 'unknown');
  assert.equal(store.readJson('cleanup.json').length, 1);
});

test('poll: явный 429 повторяется и после успеха маркер очищается', async t => {
  const { store } = makeStore(t);
  store.writeJson('channel_retry.json', {
    name: 'test.mp4', video_url: 'https://cdn.example/test.mp4',
    caption: 'Описание', status: 'retryable', attempts: 0,
  });
  let sends = 0;

  const dependencies = {
    http: async () => ({ ok: true, result: [] }),
    store,
    tg: async method => {
      if (method !== 'sendVideo') return { ok: true };
      sends += 1;
      if (sends === 1) throw Object.assign(new Error('429 later'), { httpStatus: 429 });
      return { ok: true };
    },
    publish: async () => true,
    notify: async () => {},
    deleteVideo: async () => {},
  };

  await poll(dependencies);
  assert.equal(store.readJson('channel_retry.json').attempts, 1);
  await poll(dependencies);
  assert.equal(sends, 2);
  assert.equal(store.readJson('channel_retry.json'), null);
  assert.equal(store.readJson('channel_success.json').name, 'test.mp4');
});
