'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { findScriptFactIssues } = require('../bot/script-facts');

function wowScript(year, extra = {}) {
  return {
    topic: 'Дело №5: Сигнал Вау',
    scenes: [
      { text: `В ${year}-м году радиотелескоп уловил мощнейший космический сигнал.` },
      { text: 'Сигнал длился 72 секунды на частоте около 1420 МГц.' },
    ],
    ...extra,
  };
}

test('сигнал Вау: ошибочный 1970 год отклоняется', () => {
  const issues = findScriptFactIssues(wowScript(1970));
  assert.ok(issues.some(issue => /1970/.test(issue) && /1977/.test(issue)));
});

test('сигнал Вау: правильный 1977 год проходит', () => {
  assert.deepEqual(findScriptFactIssues(wowScript(1977)), []);
});

test('сигнал Вау: неверные длительность и частота отклоняются', () => {
  const script = wowScript(1977);
  script.scenes[1].text = 'Сигнал длился 70 секунд на частоте 1400 МГц.';
  const issues = findScriptFactIssues(script);
  assert.ok(issues.some(issue => /70/.test(issue) && /72/.test(issue)));
  assert.ok(issues.some(issue => /1400/.test(issue) && /1420/.test(issue)));
});

test('однозначное противоречие года рекапу серии отклоняется', () => {
  const script = {
    topic: 'Историческая серия',
    scenes: [{ text: 'В 1900 году произошло ключевое событие.' }],
    state_update: { series: { recap: 'В 1901 году произошло ключевое событие.', plan: [] } },
  };
  assert.ok(findScriptFactIssues(script).some(issue => /1900/.test(issue) && /1901/.test(issue)));
});

test('согласованный год рекапа серии проходит', () => {
  const script = {
    topic: 'Историческая серия',
    scenes: [{ text: 'В 1901 году произошло ключевое событие.' }],
    state_update: { series: { recap: 'В 1901 году произошло ключевое событие.', plan: [] } },
  };
  assert.deepEqual(findScriptFactIssues(script), []);
});
