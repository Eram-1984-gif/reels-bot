'use strict';

// Детерминированный барьер после генеративного QA: проверяет несколько
// подтверждённых опорных фактов и числовую преемственность внутри серии.
function textOf(script) {
  return (Array.isArray(script && script.scenes) ? script.scenes : [])
    .map(scene => String(scene && scene.text || ''))
    .join(' ');
}

function extractYears(text) {
  return [...new Set((String(text || '').match(/\b(?:1[0-9]{3}|20[0-9]{2})\b/g) || []))];
}

function isWowSignal(script, text) {
  const topic = String(script && script.topic || '');
  return /\bwow!?\s+signal\b/i.test(topic + ' ' + text)
    || /сигнал[а-яё]*\s*[«»"'“”]*(?:вау|wow)(?=$|[^a-zа-яё0-9])/iu.test(topic + ' ' + text);
}

function wowSignalIssues(text) {
  const issues = [];
  const yearPattern = /\b(1[0-9]{3}|20[0-9]{2})(?:-[а-яё]+)?(?=$|[^a-zа-яё0-9])/giu;
  for (const match of text.matchAll(yearPattern)) {
    const year = match[1];
    if (year === '1977') continue;
    const index = match.index || 0;
    const local = text.slice(Math.max(0, index - 12), index + match[0].length + 24);
    if (!/-[а-яё]+/iu.test(match[0]) && !/год[а-яё]*/iu.test(local)) continue;
    const context = text.slice(Math.max(0, index - 100), index + match[0].length + 100);
    if (/сигнал|радиотелескоп|big ear/iu.test(context)
        && /прин[а-яё]+|обнаруж[а-яё]+|улов[а-яё]+|зафикс[а-яё]+|получ[а-яё]+|зарегистр[а-яё]+|пойм[а-яё]+/iu.test(context)) {
      issues.push(`Сигнал «Вау»: год ${year}, должно быть 1977 (15 августа).`);
    }
  }
  for (const match of text.matchAll(/\b(\d{1,3})\s*(?:секунд[а-яё]*|сек\.?|seconds?\b)/giu)) {
    if (match[1] !== '72') {
      issues.push(`Сигнал «Вау»: длительность ${match[1]} с, опорное значение — 72 с.`);
    }
  }
  for (const match of text.matchAll(/\b(\d{3,4})(?:[.,]\d+)?\s*(?:мгц|mhz)(?=$|[^a-zа-яё0-9])/giu)) {
    if (match[1] !== '1420') {
      issues.push(`Сигнал «Вау»: частота ${match[1]} МГц, опорное значение — около 1420 МГц.`);
    }
  }
  return issues;
}

function continuityIssues(script, text) {
  const series = script && script.state_update && script.state_update.series;
  if (!series) return [];
  const reference = [series.recap, ...(Array.isArray(series.plan) ? series.plan : [])]
    .filter(Boolean).join(' ');
  const scriptYears = extractYears(text);
  const referenceYears = extractYears(reference);
  // Сравниваем только однозначный случай: и текст, и опорный план называют
  // ровно один год. Новые даты в насыщенном фактами эпизоде не блокируем.
  if (scriptYears.length === 1 && referenceYears.length === 1
      && scriptYears[0] !== referenceYears[0]) {
    return [`Год ${scriptYears[0]} противоречит плану/рекапу серии (${referenceYears[0]}).`];
  }
  return [];
}

function findScriptFactIssues(script) {
  const text = textOf(script);
  if (!text) return ['Пустой текст сцен.'];
  const issues = isWowSignal(script, text) ? wowSignalIssues(text) : [];
  return [...new Set([...issues, ...continuityIssues(script, text)])];
}

module.exports = { findScriptFactIssues, extractYears, textOf };
