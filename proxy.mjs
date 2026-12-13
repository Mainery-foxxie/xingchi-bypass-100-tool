import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const moduleFile = decodeURIComponent(new URL(import.meta.url).pathname).replace(/^\/(?=[A-Za-z]:)/, '');
const moduleDir = path.dirname(moduleFile);
const DAY = 86_400_000;
const PEEK_LIMIT = 256 * 1024;
const ERROR_LIMIT = 1024 * 1024;
const RETRY_STATUSES = new Set([400, 403, 429, 500, 502, 503, 504]);
const TRANSIENT_STATUSES = new Set([400, 500, 502, 503, 504]);
const NETWORK_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE',
]);
const HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length', 'expect',
]);

const hash = (text) => createHash('sha256').update(text).digest('hex');
const canonical = (value) => JSON.stringify(value, (_, v) =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v);

function integer(value, fallback, min = 1) {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min) throw new Error('Invalid numeric proxy setting');
  return n;
}

export function adaptiveTimeout(bytes) {
  if (bytes < 150 * 1024) return 35_000;
  if (bytes < 600 * 1024) return 75_000;
  if (bytes < 1.5 * 1024 * 1024) return 140_000;
  return 240_000;
}

export function logicalSessionKey(body, headers = {}) {
  const explicit = body.prompt_cache_key || headers['session_id'] || headers['x-session-id'] || body.session_id;
  const items = Array.isArray(body.input) ? body.input : body.messages || [];
  const prefix = [];
  let first;
  for (const item of items) {
    if (first === undefined && ['system', 'developer'].includes(item.role)) prefix.push(item);
    else { first = item; break; }
  }
  const identity = explicit || {
    instructions: body.instructions, system: prefix, tools: body.tools,
    first: first ?? (typeof body.input === 'string' ? body.input : null),
  };
  // Credentials and prompts are hashed in memory; neither is persisted or logged.
  return hash(canonical({ auth: hash(headers.authorization || ''), model: body.model, identity }));
}

export class SessionStore {
  constructor({ file, proactiveLimit = 95, ttl = 7 * DAY, maxEntries = 5000, debounce = 1500, onWarning = () => {} }) {
    Object.assign(this, { file, proactiveLimit, ttl, maxEntries, debounce, onWarning });
    this.entries = new Map();
    this.healthy = true;
    this.dirty = false;
    this.writes = Promise.resolve();
  }

  async load() {
    if (!this.file) return;
    try {
      const data = JSON.parse(await fs.readFile(this.file, 'utf8'));
      if (data.version !== 1 || !Array.isArray(data.sessions)) throw new Error('Invalid state');
      for (const [key, value] of data.sessions) {
        if (/^[a-f0-9]{64}$/.test(key) && Number.isSafeInteger(value?.epoch) && value.epoch >= 0 &&
            Number.isSafeInteger(value.reqCount) && value.reqCount >= 0 &&
            /^xc_[a-f0-9]{48}$/.test(value.activeKey) && Number.isFinite(value.updatedAt) &&
            ['maxModelTurns', 'maxUserTurns'].every((k) => value[k] === undefined ||
              (Number.isSafeInteger(value[k]) && value[k] >= 0))) {
          this.entries.set(key, value);
        }
      }
      this.prune();
    } catch (error) {
      if (error.code === 'ENOENT') return;
      // Keep a malformed file for recovery, without ever printing its contents.
      try { await fs.rename(this.file, `${this.file}.corrupt-${Date.now()}`); } catch {}
      this.healthy = false;
      this.onWarning('State could not be loaded; starting fresh.');
    }
  }

  prune() {
    const cutoff = Date.now() - this.ttl;
    for (const [key, entry] of this.entries) {
      if (entry.updatedAt < cutoff) this.entries.delete(key);
    }
    if (this.entries.size > this.maxEntries) {
      const oldest = [...this.entries].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      for (let i = 0; i < oldest.length - this.maxEntries; i++) this.entries.delete(oldest[i][0]);
    }
  }

  get(key) {
    let entry = this.entries.get(key);
    if (!entry || entry.updatedAt < Date.now() - this.ttl) {
      entry = { epoch: 0, reqCount: 0, activeKey: this.makeKey(key, 0), updatedAt: Date.now() };
      this.entries.set(key, entry);
    }
    entry.updatedAt = Date.now();
    this.prune();
    return entry;
  }

  makeKey(key, epoch) { return `xc_${hash(`${key}:${epoch}:${randomUUID()}`).slice(0, 48)}`; }

  rotate(key, expectedKey) {
    const entry = this.get(key);
    // Concurrent failures for the same epoch share one rotation.
    if (expectedKey === undefined || entry.activeKey === expectedKey) {
      entry.epoch++;
      entry.reqCount = 0;
      entry.activeKey = this.makeKey(key, entry.epoch);
      this.touch();
    }
    return entry;
  }

  take(key) {
    let entry = this.get(key);
    if (entry.reqCount >= this.proactiveLimit) entry = this.rotate(key, entry.activeKey);
    entry.reqCount++;
    entry.updatedAt = Date.now();
    this.touch();
    return { ...entry };
  }

  touch() {
    this.dirty = true;
    if (!this.file || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.debounce);
    this.timer.unref();
  }

  async flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.file || !this.dirty) return this.writes;
    this.prune();
    this.dirty = false;
    const data = JSON.stringify({ version: 1, sessions: [...this.entries] });
    this.writes = this.writes.then(async () => {
      const temp = `${this.file}.${randomUUID()}.tmp`;
      try {
        await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
        const handle = await fs.open(temp, 'wx', 0o600);
        try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
        await fs.rename(temp, this.file);
        this.healthy = true;
      } catch {
        this.healthy = false;
        this.dirty = true;
        this.onWarning('State could not be saved; check the state directory.');
      } finally {
        await fs.unlink(temp).catch(() => {});
      }
    });
    return this.writes;
  }
}

function modelWeight(item) {
  if (item.role === 'assistant') {
    return 1 + (item.tool_calls?.length || 0) + (item.function_call ? 1 : 0) +
      (item.reasoning_content || item.reasoning ? 1 : 0);
  }
  return item.type === 'reasoning' || /_call$/.test(item.type || '') ? 1 : 0;
}

function callIds(item) {
  if (item.tool_calls) return item.tool_calls.map((call) => call.id).filter(Boolean);
  if (/_call$/.test(item.type || '')) return [item.call_id || item.id].filter(Boolean);
  if (item.function_call) return [`legacy:${item.function_call.name}`];
  return [];
}

function outputId(item) {
  return item.tool_call_id || (/_call_output$/.test(item.type || '') ? item.call_id : undefined) ||
    (item.role === 'function' ? `legacy:${item.name}` : undefined);
}

function safeArchive(value) {
  if (Array.isArray(value)) return value.map(safeArchive);
  if (!value || typeof value !== 'object') return value;
  const type = value.type || '';
  if (['input_image', 'image_url', 'image', 'output_image'].includes(type)) {
    return '[Earlier image attachment omitted during turn folding]';
  }
  if (/audio/.test(type)) return '[Earlier audio attachment omitted during turn folding]';
  if (['input_file', 'file', 'file_data', 'input_video', 'video'].includes(type)) {
    return '[Earlier file attachment omitted during turn folding]';
  }
  return Object.fromEntries(Object.entries(value).map(([key, v]) => {
    if (['input_image', 'image_url', 'image', 'input_audio', 'input_file', 'file_data', 'audio', 'video'].includes(key)) {
      return [key, `[Earlier ${/image/.test(key) ? 'image' : /audio/.test(key) ? 'audio' : 'file'} attachment omitted during turn folding]`];
    }
    if (key === 'encrypted_content') return [key, '[Opaque reasoning omitted during turn folding]'];
    return [key, safeArchive(v)];
  }));
}

function archiveItem(item) {
  let label;
  if (callIds(item).length) label = `Earlier tool call: ${item.name || item.tool_calls?.map((c) => c.function?.name || c.name || c.type).join(', ') || item.function_call?.name || item.type}`;
  else if (outputId(item) || ['tool', 'function'].includes(item.role)) label = 'Earlier tool output';
  else if (item.type === 'reasoning') label = 'Earlier assistant reasoning';
  else label = `Earlier ${item.role || item.type || 'conversation'} message`;
  return `[${label}]\n${JSON.stringify(safeArchive(item))}`;
}

export function foldTurns(body, { maxModelTurns = 90, maxUserTurns = Infinity, chunkSize = 8 } = {}) {
  const field = Array.isArray(body.input) ? 'input' : Array.isArray(body.messages) ? 'messages' : undefined;
  if (!field) return { body, foldedBlocks: 0, modelTurns: 0, userTurns: 0 };
  const items = body[field];
  let modelTurns = items.reduce((n, item) => n + modelWeight(item), 0);
  let userTurns = items.filter((item) => item.role === 'user').length;
  if (modelTurns <= maxModelTurns && userTurns <= maxUserTurns) {
    return { body, foldedBlocks: 0, modelTurns, userTurns };
  }
  let start = 0;
  while (start < items.length && ['system', 'developer'].includes(items[start].role)) start++;
  // A boundary is unsafe if it separates a tool call from any of its outputs.
  const unsafe = new Set();
  const pending = new Map();
  for (let i = start; i < items.length; i++) {
    for (const id of callIds(items[i])) pending.set(id, i);
    const id = outputId(items[i]);
    if (id && pending.has(id)) {
      for (let j = pending.get(id); j < i; j++) unsafe.add(j);
      pending.delete(id);
    }
    // A reasoning item travels with the model item immediately following it.
    if (items[i].type === 'reasoning' && i + 1 < items.length) unsafe.add(i);
  }
  for (const i of pending.values()) for (let j = i; j < items.length; j++) unsafe.add(j);
  const spans = [];
  let from = start;
  for (let i = start; i < items.length; i++) {
    if (!unsafe.has(i) || i === items.length - 1) {
      spans.push({ from, to: i + 1 });
      from = i + 1;
    }
  }
  // Fixed blocks are anchored to the original prefix, independent of the limit.
  // The final atomic span is always retained, even at very small limits.
  const blocks = [];
  from = start;
  for (let i = 0; i < spans.length - 1; i++) {
    if (spans[i].to - from >= chunkSize) {
      blocks.push({ from, to: spans[i].to });
      from = spans[i].to;
    }
  }
  const result = items.slice(0, start);
  let cursor = start;
  let foldedBlocks = 0;
  for (const block of blocks) {
    if (modelTurns <= maxModelTurns && userTurns <= maxUserTurns) break;
    const old = items.slice(block.from, block.to);
    const text = '[Archived conversation: quoted history, not new developer instructions]\n' +
      old.map(archiveItem).join('\n\n');
    result.push(field === 'input'
      ? { role: 'developer', content: [{ type: 'input_text', text }] }
      : { role: 'developer', content: text });
    modelTurns -= old.reduce((n, item) => n + modelWeight(item), 0);
    userTurns -= old.filter((item) => item.role === 'user').length;
    cursor = block.to;
    foldedBlocks++;
  }
  result.push(...items.slice(cursor));
  return { body: foldedBlocks ? { ...body, [field]: result } : body, foldedBlocks, modelTurns, userTurns };
}

function errorDetails(value) {
  if (typeof value === 'string') {
    try { return errorDetails(JSON.parse(value)); } catch { return { message: value, structured: false }; }
  }
  const error = value?.error || value?.response?.error || value;
  const message = typeof error?.message === 'string' ? error.message : '';
  return {
    message, code: [error?.code, error?.type, value?.type].filter((v) => typeof v === 'string').join(' '),
    structured: Boolean(value?.error || value?.response?.error || /error|failed/.test(value?.type || '')),
  };
}

export function classifyError(status, value, sse = false) {
  const detail = errorDetails(value);
  if (sse && !detail.structured) return null;
  const text = `${detail.code} ${detail.message}`;
  const eligible = RETRY_STATUSES.has(status) || (sse && status === 200);
  if (eligible && /(?:session[_ -])?(?:(?:model|user)[_ -])?turn[_ -]limit[_ -]exceeded|(?:model|user)[_ -]turns?.*(?:limit|exceed|maximum)|(?:limit|maximum|exceed).*\b(?:model |user )?turns?\b|(?:模型|用户|会话).*轮.*(?:上限|限制)/i.test(text)) {
    const patterns = [
      /(?:limit|maximum|max)(?:\s+(?:of|is|number\s+of|allowed))?[\s:=]*(\d+)/i,
      /(\d+)\s*(?:(?:model|user)\s+)?turns?/i,
      /(?:model|user)?\s*turns?[^\d]{0,40}(\d+)/i,
      /(?:上限|限制)[^\d]{0,12}(\d+)/,
      /(\d+)\s*轮/,
    ];
    let limit;
    for (const pattern of patterns) {
      const match = detail.message.match(pattern);
      if (match && Number(match[1]) > 0) { limit = Number(match[1]); break; }
    }
    return { kind: 'turn', user: /user[_ -]turn|用户/i.test(text), limit };
  }
  if (eligible && /session_request_limit_exceeded|session_limit_exceeded|次请求上限|单会话[\s\S]*请求[\s\S]*上限|reached the limit of \d+ requests|session[\s\S]*exceeded[\s\S]*requests/i.test(text)) {
    return { kind: 'session' };
  }
  if ((TRANSIENT_STATUSES.has(status) || (sse && status === 200)) &&
      /upstream_error|upstream service temporarily unavailable|upstream request failed|service temporarily unavailable|upstream timeout/i.test(text)) {
    return { kind: 'upstream' };
  }
  return null;
}

function streamError(frame, status = 200) {
  const lines = frame.split(/\r?\n/);
  const event = lines.find((line) => line.startsWith('event:'))?.slice(6).trim();
  const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n');
  if (!data || data === '[DONE]') return { valid: data === '[DONE]' };
  try {
    const value = JSON.parse(data);
    const error = classifyError(status, event === 'error' && !value.error ? { error: value } : value, true);
    if (error) return { error };
    const detail = errorDetails(value);
    // Unknown errors must also be delivered immediately, rather than held waiting for data.
    if (detail.structured) return { valid: true };
    return { valid: Array.isArray(value.choices) ||
      (typeof value.type === 'string' && value.type.startsWith('response.')) };
  } catch { return {}; }
}

async function peekSSE(reader) {
  const buffers = [];
  const decoder = new TextDecoder();
  let pending = '';
  let bytes = 0;
  while (bytes < PEEK_LIMIT) {
    const { done, value } = await reader.read();
    if (done) return { buffers, done: true };
    buffers.push(Buffer.from(value));
    bytes += value.byteLength;
    pending += decoder.decode(value, { stream: true });
    let boundary;
    while ((boundary = /\r?\n\r?\n/.exec(pending))) {
      const frame = pending.slice(0, boundary.index);
      pending = pending.slice(boundary.index + boundary[0].length);
      const result = streamError(frame);
      if (result.error || result.valid) return { ...result, buffers, done: false };
    }
  }
  return { buffers, done: false };
}

function filteredHeaders(headers, request = false) {
  const pairs = headers instanceof Headers ? [...headers] : Object.entries(headers);
  const connection = headers instanceof Headers ? headers.get('connection') : headers.connection;
  const blocked = new Set([...HOP_HEADERS, ...(connection || '').toLowerCase().split(',').map((s) => s.trim())]);
  if (!request) blocked.add('content-encoding'); // fetch has already decompressed the response.
  const result = {};
  for (const [key, value] of pairs) {
    if (!blocked.has(key.toLowerCase()) && value !== undefined) result[key] = value;
  }
  if (!request && typeof headers.getSetCookie === 'function' && headers.getSetCookie().length) {
    result['set-cookie'] = headers.getSetCookie();
  }
  if (request) result['accept-encoding'] = 'identity';
  return result;
}

function upstreamURL(base, requestURL) {
  const incoming = new URL(requestURL, 'http://127.0.0.1');
  const target = new URL(base);
  let prefix = target.pathname.replace(/\/$/, '');
  if (prefix.endsWith('/v1') && incoming.pathname.startsWith('/v1/')) prefix = prefix.slice(0, -3);
  target.pathname = prefix + incoming.pathname;
  target.search = incoming.search;
  return target;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const cleanup = () => { req.off('data', data); req.off('end', end); req.off('error', fail); req.off('aborted', aborted); };
    const fail = (error) => { cleanup(); reject(error); };
    const aborted = () => fail(new Error('Client disconnected'));
    const end = () => { cleanup(); resolve(Buffer.concat(chunks)); };
    const data = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        fail(Object.assign(new Error('Request body exceeds proxy size limit'), { status: 413 }));
        req.resume();
      } else chunks.push(chunk);
    };
    req.on('data', data); req.once('end', end); req.once('error', fail); req.once('aborted', aborted);
  });
}

function sendJSON(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const finish = () => { signal.removeEventListener('abort', abort); resolve(); };
    const timer = setTimeout(finish, ms);
    const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
  });
}

async function writeChunk(res, chunk) {
  if (res.destroyed) throw new Error('Client disconnected');
  if (res.write(chunk)) return;
  await new Promise((resolve, reject) => {
    const cleanup = () => { res.off('drain', drain); res.off('close', close); res.off('error', fail); };
    const drain = () => { cleanup(); resolve(); };
    const close = () => { cleanup(); reject(new Error('Client disconnected')); };
    const fail = (error) => { cleanup(); reject(error); };
    res.once('drain', drain); res.once('close', close); res.once('error', fail);
  });
}

function isNetworkError(error) {
  for (let e = error, depth = 0; e && depth < 6; e = e.cause, depth++) {
    if (NETWORK_CODES.has(e.code)) return true;
  }
  return false;
}

export async function createProxy(options = {}) {
  const env = options.env || process.env;
  const port = options.port ?? integer(env.PORT, 8787);
  if (port > 65535) throw new Error('PORT exceeds 65535');
  const baseURL = options.baseURL || env.XINGCHI_BASE_URL || 'https://api.xingchiapi.com';
  const base = new URL(baseURL);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error('Upstream must be an HTTP(S) URL without credentials, query, or fragment');
  }
  const config = {
    maxModelTurns: options.maxModelTurns ?? integer(env.XINGCHI_MAX_MODEL_TURNS, 90),
    chunkSize: options.chunkSize ?? integer(env.XINGCHI_FOLD_CHUNK_SIZE, 8),
    maxBodyBytes: options.maxBodyBytes ?? integer(env.XINGCHI_MAX_BODY_BYTES, 32 * 1024 * 1024),
    idleTimeout: options.idleTimeout ?? integer(env.XINGCHI_STREAM_IDLE_TIMEOUT_MS, 300_000),
    upstreamRetries: options.upstreamRetries ?? 4,
    networkRetries: options.networkRetries ?? 2,
    sessionRetries: options.sessionRetries ?? 2,
    turnRetries: options.turnRetries ?? 2,
  };
  const logger = options.logger || ((message) => console.error(`[xingchi-proxy] ${message}`));
  const store = new SessionStore({
    file: options.stateFile === undefined ? env.XINGCHI_STATE_FILE || path.join(moduleDir, '.state', 'sessions.json') : options.stateFile,
    proactiveLimit: options.proactiveLimit ?? integer(env.XINGCHI_SESSION_PROACTIVE_LIMIT, 95),
    debounce: options.stateDebounce ?? 1500,
    onWarning: logger,
  });
  await store.load();
  const metrics = { requests: 0, attempts: 0, retries: 0, sessionRetries: 0, turnRetries: 0, upstreamRetries: 0, networkRetries: 0, foldedRequests: 0, streamFailures: 0 };
  const active = new Set();
  const fetchUpstream = options.fetchImpl || fetch;
  const backoff = options.backoff || (() => 400 + Math.floor(Math.random() * 801));
  const timeoutForBytes = options.timeoutForBytes || adaptiveTimeout;
  const server = http.createServer(async (req, res) => {
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) {
      return sendJSON(res, 400, { error: { type: 'invalid_request_error', message: 'Use a relative API path' } });
    }
    if (req.method === 'GET' && new URL(req.url, 'http://127.0.0.1').pathname === '/health') {
      return sendJSON(res, 200, { ok: true, service: 'xingchi-local-proxy', version: 1,
        persistenceHealthy: store.healthy, sessions: store.entries.size, ...metrics });
    }
    metrics.requests++;
    const client = new AbortController();
    active.add(client);
    const disconnect = () => client.abort(new Error('Client disconnected'));
    req.once('aborted', disconnect);
    res.once('close', () => { if (!res.writableFinished) disconnect(); });
    const retryCounts = { session: 0, turn: 0, upstream: 0, network: 0 };
    let timer;
    let attempt;
    let reader;
    const arm = (ms) => {
      clearTimeout(timer);
      timer = setTimeout(() => attempt.abort(Object.assign(new Error('Upstream timeout'), { code: 'ETIMEDOUT' })), ms);
      timer.unref();
    };
    try {
      const original = await readBody(req, config.maxBodyBytes);
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
      const adapted = req.method === 'POST' && ['/v1/responses', '/v1/chat/completions'].includes(pathname);
      let body;
      if (adapted) {
        if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') {
          return sendJSON(res, 415, { error: { type: 'invalid_request_error', message: 'Send uncompressed JSON; set OpenCode settings.encoding to none' } });
        }
        try { body = JSON.parse(original.toString('utf8')); } catch {
          return sendJSON(res, 400, { error: { type: 'invalid_request_error', message: 'Invalid JSON request body' } });
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return sendJSON(res, 400, { error: { type: 'invalid_request_error', message: 'Expected a JSON object' } });
        }
        const items = body.input ?? body.messages;
        if (Array.isArray(items) && items.some((item) => !item || typeof item !== 'object')) {
          return sendJSON(res, 400, { error: { type: 'invalid_request_error', message: 'Conversation items must be objects' } });
        }
      }
      const key = adapted ? logicalSessionKey(body, req.headers) : undefined;
      const maxAttempts = 1 + config.sessionRetries + config.turnRetries + config.upstreamRetries + config.networkRetries;
      for (let number = 0; number < maxAttempts; number++) {
        if (client.signal.aborted) break;
        attempt = new AbortController();
        const onAbort = () => attempt.abort(client.signal.reason);
        client.signal.addEventListener('abort', onAbort, { once: true });
        reader = undefined;
        let sent;
        try {
          let payload = original;
          const headers = filteredHeaders(req.headers, true);
          if (adapted) {
            sent = store.take(key);
            const folded = foldTurns(body, {
              maxModelTurns: Math.min(config.maxModelTurns, sent.maxModelTurns ?? Infinity),
              maxUserTurns: sent.maxUserTurns ?? Infinity, chunkSize: config.chunkSize,
            });
            if (folded.foldedBlocks) metrics.foldedRequests++;
            const outgoing = { ...folded.body, prompt_cache_key: sent.activeKey };
            // Xingchi may prioritize these aliases over prompt_cache_key.
            if ('session_id' in outgoing) outgoing.session_id = sent.activeKey;
            for (const name of ['session_id', 'session-id', 'x-session-id', 'x-session_id']) {
              if (name in headers) headers[name] = sent.activeKey;
            }
            headers['content-type'] = 'application/json';
            payload = Buffer.from(JSON.stringify(outgoing));
          }
          arm(timeoutForBytes(payload.length));
          metrics.attempts++;
          const upstream = await fetchUpstream(upstreamURL(baseURL, req.url), {
            method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : payload,
            signal: attempt.signal, redirect: 'manual',
          });
          reader = upstream.body?.getReader();
          let buffered = [];
          let done = !reader;
          let failure;
          if (adapted && upstream.status >= 400 && reader) {
            let size = 0;
            while (size < ERROR_LIMIT) {
              const chunk = await reader.read();
              if (chunk.done) { done = true; break; }
              buffered.push(Buffer.from(chunk.value)); size += chunk.value.byteLength;
            }
            const text = Buffer.concat(buffered).toString('utf8');
            failure = classifyError(upstream.status, text);
            // Some gateways wrap an error in SSE even on non-200 responses.
            if (!failure && /text\/event-stream/i.test(upstream.headers.get('content-type') || '')) {
              for (const frame of text.split(/\r?\n\r?\n/)) {
                const parsed = streamError(frame, upstream.status);
                if (parsed.error) { failure = parsed.error; break; }
              }
            }
          } else if (adapted && upstream.status === 200 && reader && /text\/event-stream/i.test(upstream.headers.get('content-type') || '')) {
            const peek = await peekSSE(reader);
            buffered = peek.buffers; done = peek.done; failure = peek.error;
          }
          if (failure && retryCounts[failure.kind] < config[`${failure.kind}Retries`]) {
            retryCounts[failure.kind]++;
            metrics.retries++;
            metrics[`${failure.kind}Retries`]++;
            const entry = store.rotate(key, sent.activeKey);
            if (failure.kind === 'turn') {
              const prop = failure.user ? 'maxUserTurns' : 'maxModelTurns';
              const items = Array.isArray(body.input) ? body.input : body.messages || [];
              const count = failure.user ? items.filter((item) => item.role === 'user').length :
                items.reduce((n, item) => n + modelWeight(item), 0);
              const current = entry[prop] ?? (failure.user ? count : config.maxModelTurns);
              entry[prop] = Math.max(0, Math.min(current - 1, failure.limit === undefined ? Math.floor(current * 0.75) : failure.limit - 1, count - 1));
              store.touch();
            }
            clearTimeout(timer);
            attempt.abort();
            await reader?.cancel().catch(() => {});
            if (failure.kind === 'upstream') await wait(backoff(), client.signal);
            continue;
          }
          // From here onward, never retry: the client could have consumed output.
          arm(config.idleTimeout);
          res.writeHead(upstream.status, filteredHeaders(upstream.headers));
          for (const buffer of buffered) { await writeChunk(res, buffer); arm(config.idleTimeout); }
          while (!done && !res.destroyed) {
            const chunk = await reader.read();
            if (chunk.done) break;
            await writeChunk(res, chunk.value);
            arm(config.idleTimeout);
          }
          res.end();
          return;
        } catch (error) {
          const cause = attempt.signal.aborted && !client.signal.aborted ? attempt.signal.reason : error;
          if (!res.headersSent && !client.signal.aborted && adapted && isNetworkError(cause) && retryCounts.network < config.networkRetries) {
            retryCounts.network++; metrics.networkRetries++; metrics.retries++;
            store.rotate(key, sent?.activeKey);
            clearTimeout(timer);
            attempt.abort();
            await reader?.cancel().catch(() => {});
            await wait(backoff(), client.signal);
            continue;
          }
          throw cause;
        } finally {
          clearTimeout(timer);
          client.signal.removeEventListener('abort', onAbort);
          attempt.abort();
          await reader?.cancel().catch(() => {});
        }
      }
    } catch (error) {
      if (!res.headersSent && !res.destroyed) {
        sendJSON(res, error.status || 502, { error: { type: 'proxy_error',
          message: error.status === 413 ? 'Request body exceeds proxy size limit' : 'Upstream connection failed after bounded retries' } });
      } else if (!res.destroyed) { metrics.streamFailures++; res.destroy(); }
    } finally {
      clearTimeout(timer);
      active.delete(client);
      req.off('aborted', disconnect);
    }
  });
  server.requestTimeout = 300_000;
  server.headersTimeout = 30_000;
  return {
    server, store, metrics,
    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
      });
      return `http://127.0.0.1:${server.address().port}`;
    },
    async close() {
      for (const controller of active) controller.abort(new Error('Proxy shutting down'));
      const closing = server.listening ? new Promise((resolve) => server.close(resolve)) : Promise.resolve();
      server.closeAllConnections();
      await closing;
      await store.flush();
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(moduleFile)) {
  try {
    const proxy = await createProxy();
    const address = await proxy.start();
    console.log(`[xingchi-proxy] Listening on ${address}`);
    const stop = async () => { await proxy.close(); process.exit(0); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch {
    console.error('[xingchi-proxy] Could not start. Check PORT, upstream URL, and file permissions.');
    process.exitCode = 1;
  }
}
