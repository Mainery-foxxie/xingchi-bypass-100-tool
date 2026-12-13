import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createProxy, SessionStore, adaptiveTimeout, classifyError, foldTurns, logicalSessionKey } from './proxy.mjs';

const tempRoot = process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode')
  : process.env.TMPDIR || process.env.TEMP || process.cwd();
const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const responseBody = (extra = {}) => ({ model: 'test-model', input: [{ role: 'user', content: 'hello' }], ...extra });
const chatBody = (extra = {}) => ({ model: 'test-model', messages: [{ role: 'user', content: 'hello' }], ...extra });

async function fixture(t, handler, options = {}) {
  const requests = [];
  const upstream = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString();
      let body;
      try { body = JSON.parse(raw); } catch {}
      const recorded = { body, raw, url: req.url, headers: req.headers, method: req.method };
      requests.push(recorded);
      await handler(recorded, res, requests.length, req);
    } catch {
      if (!res.destroyed) res.destroy();
    }
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const proxy = await createProxy({ env: {}, port: 0, stateFile: null,
    baseURL: `http://127.0.0.1:${upstream.address().port}`, backoff: () => 0,
    logger: () => {}, ...options });
  const url = await proxy.start();
  t.after(async () => {
    await proxy.close();
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
  });
  const post = (body = responseBody(), endpoint = '/v1/responses', headers = {}) => fetch(url + endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer test-secret', ...headers },
    body: JSON.stringify(body),
  });
  return { ...proxy, url, requests, post };
}

test('loopback binding, health, exact authorization, and GET pass-through', async (t) => {
  const f = await fixture(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'x-upstream': 'preserved' });
    res.end('{"data":[{"id":"test-model"}]}');
  });
  assert.equal(f.server.address().address, '127.0.0.1');
  const health = await (await fetch(f.url + '/health')).json();
  assert.equal(health.ok, true);
  assert.equal(f.requests.length, 0);
  const response = await fetch(f.url + '/v1/models?test=1', { headers: { authorization: 'Bearer abc.DEF-123_+' } });
  assert.equal(await response.text(), '{"data":[{"id":"test-model"}]}');
  assert.equal(response.headers.get('x-upstream'), 'preserved');
  assert.equal(f.requests[0].headers.authorization, 'Bearer abc.DEF-123_+');
  assert.equal(f.requests[0].url, '/v1/models?test=1');
});

test('proactive epochs rotate on attempt 96 and synchronize session aliases', async (t) => {
  const f = await fixture(t, (_, res) => json(res, 200, { ok: true }));
  for (let i = 0; i < 96; i++) {
    const r = await f.post(responseBody({ prompt_cache_key: 'logical-session', session_id: 'old' }),
      '/v1/responses', { 'x-session-id': 'old' });
    await r.text();
  }
  const first = f.requests[0].body.prompt_cache_key;
  assert.match(first, /^xc_[a-f0-9]{48}$/);
  assert.equal(f.requests[94].body.prompt_cache_key, first);
  assert.notEqual(f.requests[95].body.prompt_cache_key, first);
  for (const req of f.requests) {
    assert.equal(req.body.session_id, req.body.prompt_cache_key);
    assert.equal(req.headers['x-session-id'], req.body.prompt_cache_key);
  }
});

test('concurrent requests reserve counts before fetching', async (t) => {
  const f = await fixture(t, (_, res) => json(res, 200, {}), { proactiveLimit: 3 });
  await Promise.all(Array.from({ length: 10 }, async () => { await (await f.post()).text(); }));
  const counts = new Map();
  for (const req of f.requests) counts.set(req.body.prompt_cache_key, (counts.get(req.body.prompt_cache_key) || 0) + 1);
  assert.deepEqual([...counts.values()].sort(), [1, 3, 3, 3]);
});

test('logical sessions are stable as history grows and isolate models and credentials', () => {
  const a = responseBody({ instructions: 'system', tools: [] });
  const b = structuredClone(a);
  b.input.push({ role: 'assistant', content: 'hi' }, { role: 'user', content: 'next' });
  assert.equal(logicalSessionKey(a), logicalSessionKey(b));
  assert.notEqual(logicalSessionKey(a, { authorization: 'one' }), logicalSessionKey(a, { authorization: 'two' }));
  assert.notEqual(logicalSessionKey(a), logicalSessionKey({ ...a, model: 'different' }));
  assert.equal(logicalSessionKey(responseBody({ prompt_cache_key: 'explicit' })),
    logicalSessionKey(responseBody({ prompt_cache_key: 'explicit', instructions: 'changed' })));
  assert.equal(logicalSessionKey(a, { 'x-session-id': 'session' }),
    logicalSessionKey(b, { 'x-session-id': 'session' }));
});

test('epochs, counts, and learned turn limits survive an atomic disk save and reload', async (t) => {
  await fs.mkdir(tempRoot, { recursive: true });
  const dir = await fs.mkdtemp(path.join(tempRoot, 'xingchi-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.json');
  const key = logicalSessionKey(responseBody(), { authorization: 'Bearer private-key' });
  const first = new SessionStore({ file, proactiveLimit: 2 });
  first.take(key); first.take(key);
  const rotated = first.take(key);
  first.get(key).maxModelTurns = 40;
  first.touch();
  await first.flush();
  const raw = await fs.readFile(file, 'utf8');
  assert.ok(!raw.includes('private-key') && !raw.includes('hello'));
  assert.equal((await fs.readdir(dir)).length, 1);
  const next = new SessionStore({ file, proactiveLimit: 2 });
  await next.load();
  const resumed = next.take(key);
  assert.equal(resumed.epoch, 1);
  assert.equal(resumed.activeKey, rotated.activeKey);
  assert.equal(resumed.reqCount, 2);
  assert.equal(resumed.maxModelTurns, 40);
  assert.equal(next.take(key).epoch, 2);
  await next.flush();
});

test('state debounce, TTL, bounded size, and corrupt-file recovery', async (t) => {
  await fs.mkdir(tempRoot, { recursive: true });
  const dir = await fs.mkdtemp(path.join(tempRoot, 'xingchi-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.json');
  const store = new SessionStore({ file, maxEntries: 2, ttl: 1000, debounce: 5 });
  const key = logicalSessionKey(responseBody());
  store.take(key);
  await new Promise((resolve) => setTimeout(resolve, 30));
  await store.writes;
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).sessions.length, 1);
  store.get(key).updatedAt = Date.now() - 2000;
  store.prune();
  assert.equal(store.entries.size, 0);
  for (let i = 0; i < 5; i++) store.take(logicalSessionKey(responseBody({ model: `model-${i}` })));
  assert.equal(store.entries.size, 2);
  await store.flush();
  await fs.writeFile(file, '{corrupt');
  const broken = new SessionStore({ file });
  await broken.load();
  assert.equal(broken.entries.size, 0);
  assert.equal(broken.healthy, false);
  assert.ok((await fs.readdir(dir)).some((name) => name.includes('.corrupt-')));
});

const requestLimitMessages = [
  'session_request_limit_exceeded', 'session_limit_exceeded', '100次请求上限',
  '单会话已达到请求数量上限', 'You reached the limit of 100 requests', 'session has exceeded 100 requests',
];
for (const message of requestLimitMessages) {
  test(`reactive session retry: ${message}`, async (t) => {
    const f = await fixture(t, (_, res, n) => n === 1
      ? json(res, 429, { error: { message } }) : json(res, 200, { ok: true }));
    assert.equal((await f.post()).status, 200);
    assert.equal(f.requests.length, 2);
    assert.notEqual(f.requests[0].body.prompt_cache_key, f.requests[1].body.prompt_cache_key);
  });
}

test('session retries are bounded and final errors are preserved', async (t) => {
  const final = { error: { code: 'session_request_limit_exceeded', message: 'stop' } };
  const f = await fixture(t, (_, res) => json(res, 403, final));
  const response = await f.post();
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), final);
  assert.equal(f.requests.length, 3);
});

function history(count) {
  const items = [{ role: 'system', content: 'stable system instruction' }];
  for (let i = 0; i < count; i++) {
    items.push({ role: 'user', content: `question ${i}` }, { role: 'assistant', content: `answer ${i}` });
  }
  items.push({ role: 'user', content: 'current question' });
  return items;
}

test('fixed folding blocks preserve every text message and stay prefix-stable', () => {
  const original = responseBody({ input: history(12) });
  const a = foldTurns(original, { maxModelTurns: 4, chunkSize: 4 });
  const b = foldTurns({ ...original, input: history(14) }, { maxModelTurns: 4, chunkSize: 4 });
  assert.ok(a.modelTurns <= 4 && b.modelTurns <= 4);
  const archiveA = a.body.input.filter((item) => item.role === 'developer');
  const archiveB = b.body.input.filter((item) => item.role === 'developer');
  assert.deepEqual(archiveB.slice(0, archiveA.length), archiveA);
  assert.deepEqual(a.body.input[0], original.input[0]);
  const text = JSON.stringify(a.body);
  for (let i = 0; i < 12; i++) {
    assert.ok(text.includes(`question ${i}`)); assert.ok(text.includes(`answer ${i}`));
  }
  assert.equal(a.body.input.at(-1).content, 'current question');
  assert.deepEqual(original.input, history(12));
});

test('Responses folding groups reasoning, parallel calls, and outputs without dangling IDs', () => {
  const items = [];
  for (let i = 0; i < 6; i++) items.push(
    { type: 'reasoning', summary: [{ type: 'summary_text', text: `reason ${i}` }], encrypted_content: 'secret-opaque-data' },
    { type: 'function_call', name: 'read', call_id: `a${i}`, arguments: '{"file":"a"}' },
    { type: 'function_call', name: 'read', call_id: `b${i}`, arguments: '{"file":"b"}' },
    { type: 'function_call_output', call_id: `b${i}`, output: 'result b' },
    { type: 'function_call_output', call_id: `a${i}`, output: 'result a' });
  const folded = foldTurns(responseBody({ input: items }), { maxModelTurns: 4, chunkSize: 4 });
  assert.ok(folded.modelTurns <= 4);
  const kept = folded.body.input.filter((item) => item.role !== 'developer');
  for (const output of kept.filter((item) => item.type === 'function_call_output')) {
    assert.ok(kept.some((item) => item.type === 'function_call' && item.call_id === output.call_id));
  }
  const archived = JSON.stringify(folded.body.input.filter((item) => item.role === 'developer'));
  assert.ok(archived.includes('Earlier tool call: read'));
  assert.ok(archived.includes('reason 0'));
  assert.ok(!archived.includes('secret-opaque-data'));
});

test('Chat Completions keeps assistant/tool pairs together and folds reasoning text', () => {
  const messages = [];
  for (let i = 0; i < 8; i++) messages.push(
    { role: 'user', content: `query ${i}` },
    { role: 'assistant', content: null, reasoning_content: `thinking ${i}`,
      tool_calls: [{ id: `call${i}`, type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: `call${i}`, content: 'found' });
  const folded = foldTurns(chatBody({ messages }), { maxModelTurns: 6, chunkSize: 4 });
  assert.ok(folded.modelTurns <= 6);
  assert.equal(typeof folded.body.messages[0].content, 'string');
  const kept = folded.body.messages.filter((item) => item.role !== 'developer');
  for (const output of kept.filter((item) => item.role === 'tool')) {
    assert.ok(kept.some((item) => item.tool_calls?.some((c) => c.id === output.tool_call_id)));
  }
  assert.ok(JSON.stringify(folded.body).includes('thinking 0'));
});

test('all archived media is replaced by text, while recent media stays intact', () => {
  const media = [
    { type: 'input_image', image_url: 'data:image/png;base64,SECRET_IMAGE' },
    { type: 'image_url', image_url: { url: 'https://example.com/SECRET_IMAGE' } },
    { type: 'image', source: { data: 'SECRET_IMAGE' } },
    { type: 'input_audio', input_audio: { data: 'SECRET_AUDIO', format: 'wav' } },
    { type: 'input_file', file_data: 'SECRET_FILE' },
  ];
  const input = [{ role: 'user', content: media }, ...history(8), { role: 'user', content: media }];
  const folded = foldTurns(responseBody({ input }), { maxModelTurns: 2, chunkSize: 2 });
  const archived = folded.body.input.filter((item) => item.role === 'developer');
  assert.ok(archived.length);
  for (const message of archived) {
    assert.ok(message.content.every((part) => part.type === 'input_text'));
    assert.ok(!JSON.stringify(message).includes('SECRET_'));
  }
  assert.ok(JSON.stringify(archived).includes('Earlier image attachment omitted during turn folding'));
  assert.deepEqual(folded.body.input.at(-1), input.at(-1));
});

test('pending tool calls remain as live tail items', () => {
  const input = [...history(10), { type: 'reasoning', summary: [] },
    { type: 'function_call', call_id: 'pending', name: 'pending', arguments: '{}' }];
  const folded = foldTurns(responseBody({ input }), { maxModelTurns: 3, chunkSize: 4 });
  assert.deepEqual(folded.body.input.slice(-2), input.slice(-2));
});

for (const endpoint of ['/v1/responses', '/v1/chat/completions']) {
  test(`proactive folding reaches upstream: ${endpoint}`, async (t) => {
    const f = await fixture(t, (_, res) => json(res, 200, {}), { maxModelTurns: 4, chunkSize: 4 });
    const body = endpoint.endsWith('responses') ? responseBody({ input: history(12) }) : chatBody({ messages: history(12) });
    assert.equal((await f.post(body, endpoint)).status, 200);
    const items = f.requests[0].body.input || f.requests[0].body.messages;
    assert.ok(items.some((item) => item.role === 'developer'));
    assert.ok(items.filter((item) => item.role === 'assistant').length <= 4);
  });
}

for (const user of [false, true]) {
  test(`reactive ${user ? 'user' : 'model'} turn limit is learned, folded, and retried`, async (t) => {
    const f = await fixture(t, (_, res, n) => n === 1
      ? json(res, 400, { error: { code: 'session_turn_limit_exceeded', message: `Maximum ${user ? 'user' : 'model'} turns: 5` } })
      : json(res, 200, {}), { chunkSize: 2 });
    assert.equal((await f.post(responseBody({ input: history(8) }))).status, 200);
    assert.equal(f.requests.length, 2);
    const count = f.requests[1].body.input.filter((item) => item.role === (user ? 'user' : 'assistant')).length;
    assert.ok(count < 5);
    assert.notEqual(f.requests[0].body.prompt_cache_key, f.requests[1].body.prompt_cache_key);
  });
}

test('turn-limit patterns extract numeric limits, including Chinese', () => {
  assert.deepEqual(classifyError(400, { error: { code: 'session_turn_limit_exceeded', message: 'reached the limit of 100 model turns' } }),
    { kind: 'turn', user: false, limit: 100 });
  assert.deepEqual(classifyError(400, { error: { message: '用户轮次上限为 80' } }), { kind: 'turn', user: true, limit: 80 });
});

test('transient upstream errors recover with four bounded retries and preserve final status', async (t) => {
  const f = await fixture(t, (_, res, n) => n < 5
    ? json(res, 502, { error: { type: 'upstream_error', message: 'Upstream request failed' } })
    : json(res, 200, { recovered: true }));
  assert.deepEqual(await (await f.post()).json(), { recovered: true });
  assert.equal(f.requests.length, 5);
  assert.equal(new Set(f.requests.map((req) => req.body.prompt_cache_key)).size, 5);
  const exhausted = await fixture(t, (_, res) => json(res, 503, { error: { type: 'upstream_error' } }));
  assert.equal((await exhausted.post()).status, 503);
  assert.equal(exhausted.requests.length, 5);
});

test('authentication, billing, generic 429, and validation errors are not retried', async (t) => {
  for (const status of [400, 401, 402, 403, 429]) {
    const f = await fixture(t, (_, res) => json(res, status, { error: { type: 'invalid_request_error', message: 'rejected' } }));
    const response = await f.post();
    assert.equal(response.status, status);
    await response.text();
    assert.equal(f.requests.length, 1);
  }
});

test('upstream_error type is detected even with a different error code', () => {
  assert.deepEqual(classifyError(400, { error: { type: 'upstream_error', code: 'internal', message: 'failure' } }),
    { kind: 'upstream' });
});

test('generic SSE upstream errors on HTTP 429 are passed through', async (t) => {
  const f = await fixture(t, (_, res) => {
    res.writeHead(429, { 'content-type': 'text/event-stream' });
    res.end('event: error\ndata: {"type":"upstream_error","message":"rejected"}\n\n');
  });
  const response = await f.post();
  assert.equal(response.status, 429);
  assert.ok((await response.text()).includes('rejected'));
  assert.equal(f.requests.length, 1);
});

for (const kind of ['upstream', 'session', 'turn']) {
  test(`SSE ${kind} error is retried before committing headers or data`, async (t) => {
    const f = await fixture(t, (_, res, n) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-attempt': String(n) });
      if (n === 1) {
        const error = kind === 'upstream' ? { type: 'upstream_error', message: 'Upstream service temporarily unavailable' }
          : kind === 'session' ? { code: 'session_request_limit_exceeded' }
            : { code: 'session_turn_limit_exceeded', message: 'Maximum model turns: 4' };
        const frame = `: ping\r\n\r\nevent: error\r\ndata: ${JSON.stringify({ error })}\r\n\r\n`;
        res.write(frame.slice(0, 20));
        setImmediate(() => res.end(frame.slice(20)));
      } else res.end('data: {"type":"response.output_text.delta","delta":"recovered"}\n\ndata: [DONE]\n\n');
    }, { chunkSize: 2 });
    const response = await f.post(responseBody({ stream: true, input: history(8) }));
    assert.equal(response.headers.get('x-attempt'), '2');
    const text = await response.text();
    assert.ok(text.includes('recovered'));
    assert.ok(!text.includes('upstream_error') && !text.includes('limit_exceeded'));
    assert.equal(f.requests.length, 2);
  });
}

test('SSE HTTP errors are also inspected', async (t) => {
  const f = await fixture(t, (_, res, n) => {
    if (n === 1) {
      res.writeHead(502, { 'content-type': 'text/event-stream' });
      res.end('event: error\ndata: {"type":"upstream_error","message":"retry"}\n\n');
    } else json(res, 200, { ok: true });
  });
  assert.equal((await f.post()).status, 200);
  assert.equal(f.requests.length, 2);
});

test('Chat SSE is forwarded byte-for-byte and text resembling errors is not retried', async (t) => {
  const text = 'data: {"choices":[{"delta":{"content":"upstream_error session_request_limit_exceeded"}}]}\n\ndata: [DONE]\n\n';
  const f = await fixture(t, (_, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(text);
  });
  assert.equal(await (await f.post(chatBody({ stream: true }), '/v1/chat/completions')).text(), text);
  assert.equal(f.requests.length, 1);
});

test('valid created frame is flushed immediately; errors after it are not replayed', async (t) => {
  let finish;
  const f = await fixture(t, (_, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"type":"response.created","response":{"id":"r"}}\n\n');
    finish = () => res.end('data: {"type":"error","error":{"type":"upstream_error"}}\n\n');
  });
  const response = await f.post(responseBody({ stream: true }));
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.ok(new TextDecoder().decode(first.value).includes('response.created'));
  finish();
  while (!(await reader.read()).done) {}
  assert.equal(f.requests.length, 1);
});

test('SSE peek cap releases a comment-only prefix without consuming unbounded memory', async (t) => {
  const prefix = ': ' + 'x'.repeat(270 * 1024) + '\n\n';
  const f = await fixture(t, (_, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(prefix + 'data: [DONE]\n\n');
  });
  assert.equal(await (await f.post()).text(), prefix + 'data: [DONE]\n\n');
});

test('network socket failures recover before output, with a maximum of two retries', async (t) => {
  const f = await fixture(t, (_, res, n) => n < 3 ? res.destroy() : json(res, 200, { ok: true }));
  assert.equal((await f.post()).status, 200);
  assert.equal(f.requests.length, 3);
  const exhausted = await fixture(t, (_, res) => res.destroy());
  assert.equal((await exhausted.post()).status, 502);
  assert.equal(exhausted.requests.length, 3);
});

test('adaptive timeout uses payload sizes and header timeout retries are bounded', async (t) => {
  assert.equal(adaptiveTimeout(100), 35_000);
  assert.equal(adaptiveTimeout(150 * 1024), 75_000);
  assert.equal(adaptiveTimeout(600 * 1024), 140_000);
  assert.equal(adaptiveTimeout(1.5 * 1024 * 1024), 240_000);
  const f = await fixture(t, () => {}, { timeoutForBytes: () => 30 });
  const response = await f.post();
  assert.equal(response.status, 502);
  assert.equal(f.requests.length, 3);
});

test('client cancellation aborts a waiting upstream', async (t) => {
  let notify;
  const gotRequest = new Promise((resolve) => { notify = resolve; });
  let disconnected;
  const gotDisconnect = new Promise((resolve) => { disconnected = resolve; });
  const f = await fixture(t, (_, res) => {
    res.on('close', disconnected);
    notify();
  });
  const controller = new AbortController();
  const request = fetch(f.url + '/v1/responses', {
    method: 'POST', body: JSON.stringify(responseBody()), signal: controller.signal,
  }).catch(() => {});
  await gotRequest;
  controller.abort();
  await Promise.race([gotDisconnect, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('Upstream not cancelled')), 2000); timer.unref();
  })]);
  await request;
  assert.equal(f.requests.length, 1);
});

test('malformed JSON, null messages, and compressed adapted requests fail locally', async (t) => {
  const f = await fixture(t, (_, res) => json(res, 200, {}));
  for (const raw of ['{', 'null', '[]', '{"input":[null]}']) {
    const response = await fetch(f.url + '/v1/responses', { method: 'POST', body: raw });
    assert.equal(response.status, 400);
  }
  assert.equal((await f.post(responseBody(), '/v1/responses', { 'content-encoding': 'gzip' })).status, 415);
  assert.equal(f.requests.length, 0);
});

test('oversized requests receive a structured 413 without contacting upstream', async (t) => {
  const f = await fixture(t, (_, res) => json(res, 200, {}), { maxBodyBytes: 64 });
  const response = await f.post(responseBody({ input: 'x'.repeat(1024) }));
  assert.equal(response.status, 413);
  assert.equal((await response.json()).error.type, 'proxy_error');
  assert.equal(f.requests.length, 0);
});

test('multiple Set-Cookie headers survive pass-through separately', async (t) => {
  const f = await fixture(t, (_, res) => {
    res.writeHead(200, { 'set-cookie': ['one=1; Path=/', 'two=2; Path=/'] }); res.end('ok');
  });
  const response = await fetch(f.url + '/v1/custom');
  assert.deepEqual(response.headers.getSetCookie(), ['one=1; Path=/', 'two=2; Path=/']);
  assert.equal(await response.text(), 'ok');
});

test('other POST endpoints preserve raw bodies and do not receive cache keys', async (t) => {
  const f = await fixture(t, (req, res) => {
    res.writeHead(201, { 'content-type': 'application/octet-stream' }); res.end(req.raw);
  });
  const raw = '  {"raw":true}  ';
  const response = await fetch(f.url + '/v1/custom', { method: 'POST', body: raw });
  assert.equal(response.status, 201);
  assert.equal(await response.text(), raw);
  assert.equal(f.requests[0].body.prompt_cache_key, undefined);
});

test('upstream /v1 base path is not duplicated', async (t) => {
  const f = await fixture(t, (_, res) => json(res, 200, {}));
  const second = await createProxy({ env: {}, port: 0, stateFile: null,
    baseURL: `http://127.0.0.1:${f.server.address().port}/v1`, logger: () => {} });
  t.after(() => second.close());
  const url = await second.start();
  assert.equal((await fetch(url + '/v1/models')).status, 200);
  assert.equal(f.requests[0].url, '/v1/models');
});

test('redirects are returned to the client, never followed with upstream credentials', async (t) => {
  const f = await fixture(t, (_, res) => { res.writeHead(307, { location: 'https://example.com/elsewhere' }); res.end(); });
  const response = await fetch(f.url + '/v1/responses', {
    method: 'POST', body: JSON.stringify(responseBody()), redirect: 'manual',
  });
  assert.equal(response.status, 307);
  assert.equal(f.requests.length, 1);
});
