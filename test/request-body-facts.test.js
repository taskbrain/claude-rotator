import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import { AccountManager } from '../src/account-manager.js';
import { isUserTurnBoundary } from '../src/account-urgency.js';
import { safeParseBody, safeParseModel, shouldRouteToOpenAiBridge } from '../src/openai-bridge.js';
import { createProxyServer, isCanonicalFableModelId, readRequestBody } from '../src/proxy-server.js';
import { requestBodyFacts } from '../src/request-body-facts.js';
import { MemorySecretStore } from '../src/secret-store.js';
import { SESSION_ID_HEADER, sessionKeyFrom, sidHash } from '../src/session-key.js';

const bridge = { enabled: true, modelPattern: /^gpt-/ };

function countBodyParses(t, text) {
  const parse = t.mock.method(JSON, 'parse');
  return (input = text) => parse.mock.calls.filter(call => call.arguments[0] === input).length;
}

test('共有する判定を順に呼んでも同じ Buffer は一度だけ解析する', t => {
  const text = JSON.stringify({
    model: 'claude-fable-5',
    output_config: { effort: 'high' },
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
  assert.deepEqual(requestBodyFacts(body).requestEffort, { effort: 'high', effortMsg: null });
  assert.equal(parseCount(), 1);
  assert.equal(safeParseModel(Buffer.from(text)), 'claude-fable-5');
  assert.equal(parseCount(), 2);
});

test('bridge に回る本文は model だけを覚え、残りの値が必要になったら解析し直す', t => {
  const model = 'gpt-fixture';
  const userId = JSON.stringify({ session_id: ' fixture-session ' });
  const text = JSON.stringify({
    model,
    output_config: { effort: ' High ' },
    messages: [
      { role: 'system', output_config: { effort: ' Low ' } },
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    ],
    metadata: { user_id: userId },
  });
  const body = Buffer.from(text);
  const parseCount = countBodyParses(t, text);
  const routing = { route: true, model, reason: 'match' };
  assert.deepEqual(shouldRouteToOpenAiBridge(body, bridge), routing);
  assert.equal(parseCount(), 1);
  assert.equal(parseCount(userId), 0);
  const modelFacts = requestBodyFacts(body, { modelOnly: () => true });
  assert.deepEqual(modelFacts, { model });
  assert.equal(Object.isFrozen(modelFacts), true);
  assert.deepEqual(shouldRouteToOpenAiBridge(body, bridge), routing);
  assert.equal(parseCount(), 1);
  assert.equal(parseCount(userId), 0);

  assert.equal(sessionKeyFrom(null, body), 'fixture-session');
  assert.equal(isUserTurnBoundary(body), true);
  const facts = requestBodyFacts(body);
  assert.equal(facts.model, model);
  assert.deepEqual(facts.requestEffort, { effort: 'high', effortMsg: 'low' });
  assert.equal(requestBodyFacts(body), facts);
  assert.deepEqual(shouldRouteToOpenAiBridge(body, bridge), routing);
  assert.equal(parseCount(), 2);
  assert.equal(parseCount(userId), 1);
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

test('bridge が無効でも通常の判定は本文を一度だけ解析する', t => {
  const text = JSON.stringify({
    model: 'gpt-fixture',
    messages: [{ role: 'user', content: 'hello' }],
    metadata: { user_id: { session_id: 'fixture-session' } },
  });
  const body = Buffer.from(text);
  const parseCount = countBodyParses(t, text);
  assert.equal(shouldRouteToOpenAiBridge(body, { enabled: false }).route, false);
  assert.equal(sessionKeyFrom(null, body), 'fixture-session');
  assert.equal(isUserTurnBoundary(body), true);
  assert.equal(safeParseModel(body), 'gpt-fixture');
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
  assert.equal(safeParseModel(body), 'gpt-fixture');
  // 発話境界は toString()、セッション鍵は toString('utf8') をそれぞれ1回呼ぶ。
  assert.equal(toString.mock.callCount(), 2);
});

test('本文全体を返す bridge の関数は呼ぶたびに新しい木を返す', () => {
  const body = Buffer.from('{"model":"gpt-fixture","messages":[]}');
  assert.equal(safeParseModel(body), 'gpt-fixture');
  const parsed = safeParseBody(body);
  parsed.messages.push({ role: 'user', content: 'hello' });
  assert.deepEqual(safeParseBody(body), { model: 'gpt-fixture', messages: [] });
});

async function listen(t, server) {
  const maxAttempts = 5;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const { port } = server.address();
    if (port !== 37891) {
      t.after(() => new Promise(resolve => server.close(resolve)));
      return `http://127.0.0.1:${port}`;
    }
    await new Promise(resolve => server.close(resolve));
  }
  assert.fail(`OS assigned port 37891 in all ${maxAttempts} attempts`);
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

test('長すぎるセッション ID は鍵にも共有する値にも残さない', t => {
  const text = JSON.stringify({ metadata: { user_id: JSON.stringify({ session_id: 's'.repeat(1024 * 1024) }) } });
  const body = Buffer.from(text);
  const parseCount = countBodyParses(t, text);
  const facts = requestBodyFacts(body);
  assert.equal(facts.sessionId === null, true);
  assert.equal(sessionKeyFrom(null, body), null);
  assert.equal(requestBodyFacts(body), facts);
  assert.equal(parseCount(), 1);
});

test('長い model は省略せず、同じ本文でも判定のたびに解析する', t => {
  const model = `claude-fable-5-${'x'.repeat(1024 * 1024)}`;
  const text = JSON.stringify({ model, messages: [{ role: 'user', content: 'hello' }] });
  const body = Buffer.from(text);
  const parseCount = countBodyParses(t, text);
  assert.equal(safeParseModel(body) === model, true);
  assert.equal(isCanonicalFableModelId(requestBodyFacts(body).model), false);
  assert.equal(isUserTurnBoundary(body), true);
  assert.equal(parseCount(), 3);
});

test('長い model は bridge の判定でも覚えない', t => {
  const model = `gpt-${'x'.repeat(256)}`;
  const text = JSON.stringify({ model });
  const body = Buffer.from(text);
  const parseCount = countBodyParses(t, text);
  for (let call = 0; call < 2; call += 1) {
    assert.deepEqual(shouldRouteToOpenAiBridge(body, bridge), { route: true, model, reason: 'match' });
  }
  assert.equal(parseCount(), 2);
});

test('長い Fable model でもプロキシの振り分けと深さのログを保つ', async t => {
  const upstream = await listen(t, http.createServer((req, res) => {
    req.resume();
    req.on('end', () => res.end('{}'));
  }));
  const account = { id: 'fixture-account', type: 'apikey' };
  const accountManager = new AccountManager({ accounts: [account] });
  const select = t.mock.method(accountManager, 'getActiveAccount');
  const secretStore = new MemorySecretStore();
  await secretStore.set(account.id, { apiKey: '' });
  const logs = [];
  const proxy = await listen(t, createProxyServer({
    accountManager, secretStore, allowLiveClaudeCodeCredentials: false,
    config: { upstream, sessionAffinity: { mode: 'observe', persist: false }, usagePolling: { enabled: false } },
    logger: line => logs.push(line),
  }));
  const text = JSON.stringify({
    model: `claude-fable-5-${'x'.repeat(1024 * 1024)}`,
    output_config: { effort: ' High ' },
  });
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
  assert.equal(select.mock.calls[0].arguments[0], 'fable');
  const line = logs.find(line => line.includes(' proxy '));
  assert.match(line, /\bfam=fable\b/);
  assert.match(line, /\beffort=high\b/);
});

test('受信し直した本文の Buffer からモデル、系統、発話境界、鍵を取り直す', async () => {
  const first = await readRequestBody(Readable.from([Buffer.from(JSON.stringify({
    model: 'gpt-fixture',
    messages: [{ role: 'assistant', content: 'hello' }],
    metadata: { user_id: { session_id: 'first-session' } },
  }))]));
  const read = body => [
    safeParseModel(body), isCanonicalFableModelId(requestBodyFacts(body).model),
    isUserTurnBoundary(body), sessionKeyFrom(null, body),
  ];
  assert.deepEqual(read(first), ['gpt-fixture', false, false, 'first-session']);
  const replacement = await readRequestBody(Readable.from([Buffer.from(JSON.stringify({
    model: 'claude-fable-5',
    messages: [{ role: 'user', content: 'hello' }],
    metadata: { user_id: { session_id: 'second-session' } },
  }))]));
  assert.notEqual(replacement, first);
  assert.deepEqual(read(replacement), ['claude-fable-5', true, true, 'second-session']);
});

test('前提外の同じ Buffer への上書きでは先に覚えた値を返す', () => {
  const body = Buffer.from('{"model":"gpt-first"}');
  assert.equal(safeParseModel(body), 'gpt-first');
  // 作成後の上書きは共有の前提外。差し替える側は新しい Buffer を作る。
  body.write('{"model":"gpt-other"}');
  assert.equal(safeParseBody(body).model, 'gpt-other');
  assert.equal(safeParseModel(body), 'gpt-first');
});

test('特殊な本文のモデル、セッション鍵、発話境界は従来の戻り値と例外を保つ', () => {
  const wire = JSON.stringify({ model: 'gpt-wire', metadata: { user_id: { session_id: 'wire-session' } } });
  const alternate = JSON.stringify({
    model: 'gpt-alternate', messages: [{ role: 'user', content: 'hello' }],
    metadata: { user_id: { session_id: 'alternate-session' } },
  });
  class DerivedBuffer extends Buffer {
    toString() { return alternate; }
  }
  const revoked = Proxy.revocable(Buffer.from(wire), {});
  revoked.revoke();
  const cases = [
    ['自前の toString', Object.assign(Buffer.from(wire), { toString: () => alternate }), 'gpt-wire', 'alternate-session', true],
    ['自前の valueOf', Object.assign(Buffer.from(wire), { valueOf: () => alternate }), 'gpt-alternate', 'wire-session', false],
    ['Buffer の継承型', Object.setPrototypeOf(Buffer.from(wire), DerivedBuffer.prototype), 'gpt-wire', 'alternate-session', true],
    ['取り消し済み Proxy', revoked.proxy, null, TypeError, false],
    ['Uint8Array', Uint8Array.from(Buffer.from(wire)), 'gpt-wire', null, false],
    ['文字列', wire, 'gpt-wire', 'wire-session', false],
    ['オブジェクト', JSON.parse(alternate), null, 'alternate-session', true],
    ['null', null, null, null, false],
    ['undefined', undefined, null, null, false],
  ];
  for (const [label, body, model, session, boundary] of cases) {
    assert.equal(safeParseModel(body), model, label);
    if (session === TypeError) assert.throws(() => sessionKeyFrom(null, body), TypeError, label);
    else assert.equal(sessionKeyFrom(null, body), session, label);
    assert.equal(isUserTurnBoundary(body), boundary, label);
  }
});

test('独自の toString は判定ごとに呼び、セッション鍵では文字列だけを読む', t => {
  const text = JSON.stringify({
    messages: [{ role: 'user', content: 'hello' }], metadata: { user_id: { session_id: 'fixture-session' } },
  });
  const body = Buffer.from('{}');
  const toString = t.mock.method(body, 'toString', () => ({ toString: () => text }));
  assert.equal(isUserTurnBoundary(body), true);
  assert.equal(sessionKeyFrom(null, body), null);
  assert.deepEqual(toString.mock.calls.map(call => call.arguments), [[], ['utf8']]);
});

test('共有する facts と effort は凍結し、同じ Buffer では同じ値を返す', () => {
  const body = Buffer.from(JSON.stringify({
    model: 'gpt-fixture',
    output_config: { effort: 'x'.repeat(1024 * 1024) },
    messages: [{ role: 'system', output_config: { effort: ' High ' } }],
    metadata: { user_id: { session_id: ' fixture-session ' } },
  }));
  const facts = requestBodyFacts(body);
  assert.deepEqual(facts.requestEffort, { effort: 'other', effortMsg: 'high' });
  assert.throws(() => { facts.model = null; }, TypeError);
  assert.throws(() => { facts.requestEffort.effort = null; }, TypeError);
  assert.equal(requestBodyFacts(body), facts);
  assert.equal(facts.model, 'gpt-fixture');
  assert.equal(facts.sessionId, 'fixture-session');
  assert.equal(facts.requestEffort.effort, 'other');
});
