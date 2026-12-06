'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStateStore, attemptPublication } = require('../bot/publication-state');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'reels-state-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createStateStore(directory);
  store.writeJson('cleanup.json', []);
  const pending = {
    message_id: 42,
    created: 1000,
    status: 'awaiting_approval',
    attempts: 0,
    s: { topic: 'Тестовый ролик' },
    v: { name: 'test.mp4', video_url: 'https://example.invalid/test.mp4' },
  };
  return { directory, store, pending };
}

test('readJson: fallback используется только для отсутствующего файла', t => {
  const { store } = fixture(t);
  assert.deepEqual(store.readJson('missing.json', { safe: true }), { safe: true });
});

test('readJson: повреждённый JSON не заменяется пустым состоянием', t => {
  const { directory, store } = fixture(t);
  fs.writeFileSync(path.join(directory, 'pending.json'), '{"message_id":');
  assert.throws(() => store.readJson('pending.json', {}), /Не удалось прочитать состояние pending\.json/);
});

test('writeJson: файл записывается целиком, временные файлы не остаются', t => {
  const { directory, store } = fixture(t);
  store.writeJson('pending.json', { status: 'awaiting_approval', value: 1 });
  store.writeJson('pending.json', { status: 'publishing', value: 2 });
  assert.deepEqual(store.readJson('pending.json'), { status: 'publishing', value: 2 });
  assert.equal(fs.readdirSync(directory).some(name => name.endsWith('.tmp')), false);
});

test('успех: pending очищается, cleanup добавляется только после публикации', async t => {
  const { store, pending } = fixture(t);
  let statusDuringPublish;
  const notifications = [];
  const published = await attemptPublication({
    store,
    pending,
    now: () => 5000,
    publish: async () => {
      statusDuringPublish = store.readJson('pending.json').status;
      assert.deepEqual(store.readJson('cleanup.json'), []);
      return true;
    },
    notify: async text => notifications.push(text),
  });
  assert.equal(published, true);
  assert.equal(statusDuringPublish, 'publishing');
  assert.deepEqual(store.readJson('pending.json'), {});
  assert.deepEqual(store.readJson('cleanup.json'), [{ name: 'test.mp4', after: 5000 + 20 * 60 * 1000 }]);
  assert.deepEqual(notifications, []);
});

test('false от публикации: задание, видео и причина ошибки сохраняются', async t => {
  const { store, pending } = fixture(t);
  const notifications = [];
  const published = await attemptPublication({
    store,
    pending,
    now: () => 5000,
    publish: async () => false,
    notify: async text => notifications.push(text),
    lastUpdateId: 77,
  });
  assert.equal(published, false);
  const saved = store.readJson('pending.json');
  assert.equal(saved.status, 'publication_failed');
  assert.equal(saved.attempts, 1);
  assert.equal(saved.last_attempt, 5000);
  assert.equal(saved.last_update_id, 77);
  assert.match(saved.last_error, /не подтверждена/);
  assert.equal(saved.v.name, 'test.mp4');
  assert.deepEqual(store.readJson('cleanup.json'), []);
  assert.match(notifications[0], /Нажмите «Опубликовать»/);
});

test('исключение публикации: состояние не теряется, повтор увеличивает attempts', async t => {
  const { store, pending } = fixture(t);
  await attemptPublication({
    store,
    pending,
    publish: async () => { throw new Error('PostZen timeout'); },
  });
  assert.equal(store.readJson('pending.json').status, 'publication_failed');
  assert.match(store.readJson('pending.json').last_error, /PostZen timeout/);

  let attempts = 0;
  const published = await attemptPublication({
    store,
    pending: store.readJson('pending.json'),
    publish: async () => {
      attempts += 1;
      return true;
    },
  });
  assert.equal(published, true);
  assert.equal(attempts, 1);
  assert.deepEqual(store.readJson('pending.json'), {});
  assert.equal(store.readJson('cleanup.json').length, 1);
});

test('конкретная причина от publish сохраняется в pending', async t => {
  const { store, pending } = fixture(t);
  await attemptPublication({
    store,
    pending,
    publish: async () => ({ ok: false, error: 'instagram: 429 quota exceeded' }),
  });
  assert.equal(store.readJson('pending.json').last_error, 'instagram: 429 quota exceeded');
});

test('автоматический режим: сообщение объясняет повтор на следующем poll', async t => {
  const { store, pending } = fixture(t);
  const notifications = [];
  await attemptPublication({
    store,
    pending: { ...pending, message_id: 0 },
    publish: async () => false,
    notify: async text => notifications.push(text),
  });
  assert.match(notifications[0], /Следующий запуск poll/);
});

test('повторный успех не дублирует cleanup', async t => {
  const { store, pending } = fixture(t);
  store.writeJson('cleanup.json', [{ name: 'test.mp4', after: 1234 }]);
  await attemptPublication({ store, pending, publish: async () => true });
  assert.deepEqual(store.readJson('cleanup.json'), [{ name: 'test.mp4', after: 1234 }]);
});

test('сбой cleanup после успеха не оставляет задание на повторную публикацию', async t => {
  const { directory, store, pending } = fixture(t);
  const notifications = [];
  fs.writeFileSync(path.join(directory, 'cleanup.json'), 'не JSON');
  const published = await attemptPublication({
    store,
    pending,
    publish: async () => true,
    notify: async text => notifications.push(text),
  });
  assert.equal(published, true);
  assert.deepEqual(store.readJson('pending.json'), {});
  assert.match(notifications[0], /Ролик опубликован/);
});
