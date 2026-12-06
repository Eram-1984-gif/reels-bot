'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const nodeHttp = require('node:http');
const path = require('node:path');
const { httpLong, errorDetails, configureScriptBody } = require('../bot/runner');

async function withServer(handler, run) {
  const server = nodeHttp.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  try {
    return await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('httpLong waits for a delayed build response and sends JSON', async () => {
  let received = '';
  const result = await withServer((req, res) => {
    req.on('data', chunk => { received += chunk; });
    req.on('end', () => {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ video_url: 'local-test', name: 'test.mp4' }));
      }, 30);
    });
  }, url => httpLong(`${url}/build`, { body: { scenes: [] }, timeout: 1000 }));

  assert.equal(result.name, 'test.mp4');
  assert.deepEqual(JSON.parse(received), { scenes: [] });
});

test('httpLong has an explicit total timeout', async () => {
  await withServer((req, res) => {
    setTimeout(() => res.end('{}'), 200);
  }, async url => {
    await assert.rejects(
      httpLong(`${url}/build`, { body: {}, timeout: 20 }),
      /HTTP_TOTAL_TIMEOUT/,
    );
  });
});

test('network diagnostics include the nested cause and code', () => {
  const cause = new Error('Headers Timeout Error');
  cause.code = 'UND_ERR_HEADERS_TIMEOUT';
  const error = new TypeError('fetch failed', { cause });
  const text = errorDetails(error);
  assert.match(text, /fetch failed/);
  assert.match(text, /Headers Timeout Error/);
  assert.match(text, /UND_ERR_HEADERS_TIMEOUT/);
});

test('Gemini 3 retry lowers reasoning and temperature after MAX_TOKENS', () => {
  const body = {
    contents: [{ parts: [{ text: 'Напиши сценарий' }] }],
    generationConfig: { temperature: 0.9, maxOutputTokens: 8192 },
  };
  const retry = configureScriptBody(body, 'gemini-3.5-flash-lite', true);
  assert.equal(retry.generationConfig.thinkingConfig.thinkingLevel, 'LOW');
  assert.equal(retry.generationConfig.temperature, 0.5);
  assert.equal(retry.generationConfig.maxOutputTokens, 8192);
  assert.match(retry.contents[0].parts[0].text, /обрезался по лимиту токенов/);
  assert.equal(body.generationConfig.temperature, 0.9);
  assert.equal(body.contents[0].parts[0].text, 'Напиши сценарий');
});

test('Gemini 2.5 uses thinkingBudget instead of thinkingLevel', () => {
  const body = { generationConfig: {} };
  const configured = configureScriptBody(body, 'gemini-2.5-flash');
  assert.deepEqual(configured.generationConfig.thinkingConfig, { thinkingBudget: 1024 });
});

test('builder cannot downgrade to the Edge TTS handshake rejected by Microsoft', () => {
  const requirements = fs.readFileSync(path.join(__dirname, '..', 'builder', 'requirements.txt'), 'utf8');
  const match = requirements.match(/^edge-tts==(\d+)\.(\d+)\.(\d+)$/m);
  assert.ok(match, 'edge-tts must use an exact version');
  const version = match.slice(1).map(Number);
  assert.ok(
    version[0] > 7 || (version[0] === 7 && version[1] >= 3),
    'edge-tts >= 7.3.0 is required for the current Microsoft handshake',
  );
});
