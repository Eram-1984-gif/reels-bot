'use strict';

const fs = require('fs');
const path = require('path');

/** JSON-хранилище, которое не скрывает повреждение состояния и не оставляет полузаписанные файлы. */
function createStateStore(stateDir) {
  const filePath = name => path.join(stateDir, name);

  function readJson(name, fallback) {
    try {
      return JSON.parse(fs.readFileSync(filePath(name), 'utf8'));
    } catch (error) {
      if (error && error.code === 'ENOENT') return fallback;
      throw new Error(`Не удалось прочитать состояние ${name}: ${error.message}`, { cause: error });
    }
  }

  function writeJson(name, value) {
    fs.mkdirSync(stateDir, { recursive: true });
    const target = filePath(name);
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(value, null, 1) + '\n', { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(temporary, target);
    } finally {
      try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }

  return { readJson, writeJson };
}

function errorText(error) {
  return String(error && error.message || error || 'PostZen вернул неуспешный результат').slice(0, 700);
}

/**
 * Публикует ролик, сохраняя задание до подтверждённого успеха.
 * При сбое pending остаётся на диске и может быть повторно обработан.
 */
async function attemptPublication({
  pending,
  store,
  publish,
  notify = async () => {},
  now = () => Date.now(),
  cleanupDelayMs = 20 * 60 * 1000,
  lastUpdateId = 0,
}) {
  if (!pending || !pending.s || !pending.v || !pending.v.name) {
    throw new Error('Нельзя публиковать: в pending.json нет сценария или видео');
  }

  const attempt = {
    ...pending,
    status: 'publishing',
    attempts: (Number.isSafeInteger(pending.attempts) ? pending.attempts : 0) + 1,
    last_attempt: now(),
    last_update_id: lastUpdateId || pending.last_update_id || 0,
  };
  delete attempt.last_error;
  store.writeJson('pending.json', attempt);

  let published = false;
  let publicationError = '';
  try {
    const result = await publish(pending.s, pending.v);
    published = result === true;
    if (!published) {
      publicationError = result && result.error
        ? errorText(result.error)
        : 'Публикация не подтверждена хотя бы для одной площадки';
    }
  } catch (error) {
    publicationError = errorText(error);
  }

  if (!published) {
    store.writeJson('pending.json', {
      ...attempt,
      status: 'publication_failed',
      last_error: publicationError,
    });
    const retry = pending.message_id
      ? 'Нажмите «Опубликовать» под тем же видео ещё раз или отклоните его.'
      : 'Следующий запуск poll повторит публикацию автоматически.';
    await notify(`⚠️ Публикация не завершена: ${publicationError}\n\nРолик и сценарий сохранены. ${retry}`);
    return false;
  }

  // Сначала снимаем задание: сбой cleanup не должен вызывать повторную публикацию.
  store.writeJson('pending.json', {});
  try {
    const cleanup = store.readJson('cleanup.json', []);
    if (!cleanup.some(item => item.name === pending.v.name)) {
      cleanup.push({ name: pending.v.name, after: now() + cleanupDelayMs });
      store.writeJson('cleanup.json', cleanup);
    }
  } catch (error) {
    await notify(`⚠️ Ролик опубликован, но отложенное удаление исходного видео не сохранено: ${errorText(error)}`);
  }
  return true;
}

module.exports = { createStateStore, attemptPublication, errorText };
