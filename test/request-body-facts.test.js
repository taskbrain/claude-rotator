import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';

import { AccountManager } from '../src/account-manager.js';
import { isUserTurnBoundary } from '../src/account-urgency.js';
import { safeParseBody, safeParseModel, shouldRouteToOpenAiBridge } from '../src/openai-bridge.js';
import { createProxyServer } from '../src/proxy-server.js';
import { MemorySecretStore } from '../src/secret-store.js';
import { SESSION_ID_HEADER, sessionKeyFrom, sidHash } from '../src/session-key.js';

const bridge = { enabled: true, modelPattern: /^gpt-/ };

function countBodyParses(t, text) {
  const parse = t.mock.method(JSON, 'parse');
  return () => parse.mock.calls.filter(call => call.arguments[0] === text).length;
}

test('共有する判定を順に呼んでも同じ Buffer は一度だけ解析する', t => {
  const text = JSON.stringify({
    model: 'claude-fable-5',
    messages: [{ role: 'user', content: 'hello' }],
    metadata: { user_id: JSON.stringify({ session_id: 'fixture-session' }) },
  });
  const body = Buffer.from(text);
  const parseCount = countBodyParses(t, text);
  assert.deepEqual(shouldRouteToOpenAiBridge(body, bridge), {
    route: false, model: 'claude-fable-5', reason: 'no-match',
  });
  assert.equal(sessionKeyFrom(null, body), 'fixture-session');
  assert.equal(isUserTurnBoundary(body), true);
  assert.equal(isUserTurnBoundary(body), true);
  assert.equal(safeParseModel(body), 'claude-fable-5');
  assert.equal(parseCount(), 1);
  assert.equal(safeParseModel(Buffer.from(text)), 'claude-fable-5');
  assert.equal(parseCount(), 2);
});

test('ヘッダの鍵と無効な bridge の判定だけでは本文を解析しない', t => {
  const text = '{"model":"gpt-fixture"}';
  const body = Buffer.from(text);
  const parseCount = countBodyParses(t, text);
  assert.deepEqual(shouldRouteToOpenAiBridge(body, { enabled: false }), {
    route: false, model: null, reason: 'disabled',
  });
  assert.equal(sessionKeyFrom({ headers: { [SESSION_ID_HEADER]: 'header-session' } }, body), 'header-session');
  assert.equal(parseCount(), 0);
  assert.deepEqual(shouldRouteToOpenAiBridge(body, bridge), {
    route: true, model: 'gpt-fixture', reason: 'match',
  });
  assert.equal(parseCount(), 1);
});

test('本文の形式ごとに従来のモデル、発話境界、セッション鍵を返す', () => {
  const cases = [
    [{ model: 'claude-fable-5-1' }, 'claude-fable-5-1', false, null],
    [{ model: 'claude-sonnet-4-5' }, 'claude-sonnet-4-5', false, null],
    [{ model: '' }, '', false, null],
    [{ messages: [{ role: 'user', content: 'hello' }] }, null, true, null],
    [{ messages: [{ role: 'user', content: [{ type: 'tool_result' }] }] }, null, false, null],
    [{ messages: { at: false }, model: 'claude-fable-5' }, 'claude-fable-5', false, null],
    [{ metadata: { user_id: '{"session_id":"json-session"}' } }, null, false, 'json-session'],
    [{ metadata: { user_id: { session_id: ' object-session ' } } }, null, false, 'object-session'],
    [{ metadata: { user_id: 'not json' } }, null, false, null],
    [{ metadata: {} }, null, false, null],
    [{}, null, false, null],
  ];
  for (const [value, model, boundary, key] of cases) {
    const text = JSON.stringify(value);
    const body = Buffer.from(text);
    assert.equal(safeParseModel(body), model, text);
    assert.equal(safeParseModel(text), model, text);
    for (const input of [body, text, value]) {
      assert.equal(isUserTurnBoundary(input), boundary, text);
      assert.equal(sessionKeyFrom(null, input), key, text);
    }
  }
});

test('壊れた JSON と空の本文の解析失敗も共有する', t => {
  for (const text of ['{', '']) {
    const body = Buffer.from(text);
    const parseCount = countBodyParses(t, text);
    assert.equal(isUserTurnBoundary(body), false);
    assert.equal(sessionKeyFrom(null, body), null);
    assert.equal(safeParseModel(body), null);
    assert.equal(parseCount(), 1);
    t.mock.restoreAll();
  }
});

test('本文の文字列化が失敗しても判定を続けられる', t => {
  const body = Buffer.from('{"model":"gpt-fixture"}');
  const toString = t.mock.method(body, 'toString', () => { throw new RangeError('fixture conversion failure'); });
  assert.equal(isUserTurnBoundary(body), false);
  assert.equal(sessionKeyFrom(null, body), null);
  assert.equal(toString.mock.callCount(), 1);
  assert.equal(safeParseModel(body), 'gpt-fixture');
});

test('本文全体を返す bridge の関数は呼ぶたびに新しい木を返す', () => {
  const body = Buffer.from('{"model":"gpt-fixture","messages":[]}');
  assert.equal(safeParseModel(body), 'gpt-fixture');
  const parsed = safeParseBody(body);
  parsed.messages.push({ role: 'user', content: 'hello' });
  assert.deepEqual(safeParseBody(body), { model: 'gpt-fixture', messages: [] });
});

async function listen(t, server) {
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address();
  assert.notEqual(port, 37891);
  return `http://127.0.0.1:${port}`;
}

test('セッション固定が on のプロキシでも要求本文を一度だけ解析する', async t => {
  const text = JSON.stringify({
    model: ' Claude-Fable-5-20260818 ',
    output_config: { effort: ' High ' },
    messages: [
      { role: 'system', output_config: { effort: 'custom' } },
      { role: 'user', content: 'hello' },
    ],
    metadata: { user_id: { session_id: 'proxy-session' } },
  });
  let receivedBody;
  const upstream = await listen(t, http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    receivedBody = Buffer.concat(chunks).toString('utf8');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  }));
  const accounts = [{ id: 'fixture-account', type: 'apikey' }];
  const accountManager = new AccountManager({ accounts });
  const secretStore = new MemorySecretStore();
  await secretStore.set(accounts[0].id, { apiKey: '' });
  const logs = [];
  const proxy = await listen(t, createProxyServer({
    accountManager, secretStore, allowLiveClaudeCodeCredentials: false,
    config: { upstream, sessionAffinity: { mode: 'on', persist: false }, usagePolling: { enabled: false } },
    logger: line => logs.push(line),
  }));
  const parseCount = countBodyParses(t, text);
  const status = await new Promise((resolve, reject) => {
    const req = http.request(`${proxy}/v1/messages`, { method: 'POST', agent: false }, res => {
      res.on('error', reject);
      res.on('end', () => resolve(res.statusCode));
      res.resume();
    });
    req.on('error', reject);
    req.end(text);
  });
  assert.equal(status, 200);
  assert.equal(receivedBody, text);
  const line = logs.find(line => line.includes(' proxy '));
  assert.ok(line?.includes(`sid=${sidHash('proxy-session')}`));
  assert.match(line, /\bfam=fable\b/);
  assert.match(line, /\beffort=high effortMsg=other\b/);
  assert.equal(parseCount(), 1);
});
