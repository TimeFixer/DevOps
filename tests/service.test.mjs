import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { validateTargetUrl } from '../packages/shared/src/validate.js';
import { createApiHandler } from '../apps/api/src/handler.js';
import { createWorkerHandler } from '../apps/worker/src/handler.js';

async function invoke(handler, { method = 'GET', url = '/', headers = {}, body = null } = {}) {
  const chunks = body !== null ? [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))] : [];
  const req = Readable.from(chunks);
  req.method = method;
  req.url = url;
  req.headers = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])
  );

  const resHeaders = new Map();
  let raw = '';
  const res = {
    statusCode: 200,
    setHeader(k, v) {
      resHeaders.set(k.toLowerCase(), v);
    },
    getHeader(k) {
      return resHeaders.get(k.toLowerCase());
    },
    end(chunk = '') {
      raw += chunk;
    }
  };

  await handler(req, res);
  return {
    status: res.statusCode,
    headers: resHeaders,
    text: raw,
    json: raw ? JSON.parse(raw) : null
  };
}

function createMemoryStore() {
  const map = new Map();
  return {
    map,
    async createJob({ id, url }) {
      const row = {
        id,
        url,
        status: 'queued',
        result_json: null,
        error_message: null,
        attempts: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      map.set(id, row);
      return row;
    },
    async getJobById(id) {
      return map.get(id) || null;
    },
    async markJobRunning(id) {
      const row = map.get(id);
      if (!row || row.status === 'done') return null;
      row.status = 'running';
      row.attempts += 1;
      return row;
    },
    async markJobDone(id, resultObj) {
      const row = map.get(id);
      if (!row || row.status === 'done') return null;
      row.status = 'done';
      row.result_json = resultObj;
      row.error_message = null;
      return row;
    },
    async markJobFailed(id, errorMessage) {
      const row = map.get(id);
      if (!row || row.status === 'done') return null;
      row.status = 'failed';
      row.error_message = errorMessage;
      return row;
    }
  };
}

test('validateTargetUrl accepts public http/https and rejects private or invalid URLs', () => {
  assert.equal(validateTargetUrl('https://quotes.toscrape.com/js').ok, true);
  assert.equal(validateTargetUrl('http://127.0.0.1:8080').ok, false);
  assert.equal(validateTargetUrl('http://localhost/admin').ok, false);
  assert.equal(validateTargetUrl('http://192.168.1.1').ok, false);
  assert.equal(validateTargetUrl('ftp://example.com').ok, false);
  assert.equal(validateTargetUrl('not-a-url').ok, false);
});

test('API creates queued job asynchronously with 202 and enforces strict CORS', async () => {
  process.env.FRONTEND_ORIGIN = 'https://allowed.example';
  const store = createMemoryStore();
  const published = [];

  const api = createApiHandler({
    ...store,
    enqueueJob: async (msg) => {
      published.push(msg);
      return { messageId: 'msg-1' };
    }
  });

  const created = await invoke(api, {
    method: 'POST',
    url: '/jobs',
    headers: { origin: 'https://allowed.example', 'content-type': 'application/json' },
    body: { url: 'https://quotes.toscrape.com/js' }
  });

  assert.equal(created.status, 202);
  assert.equal(created.json.status, 'queued');
  assert.ok(created.json.job_id);
  assert.equal(created.headers.get('access-control-allow-origin'), 'https://allowed.example');
  assert.equal(published.length, 1);
  assert.equal(published[0].job_id, created.json.job_id);

  // Чужой origin не получает Access-Control-Allow-Origin
  const foreign = await invoke(api, {
    method: 'GET',
    url: `/jobs/${created.json.job_id}`,
    headers: { origin: 'https://evil.example' }
  });
  assert.equal(foreign.status, 200);
  assert.equal(foreign.headers.get('access-control-allow-origin'), undefined);

  // Пока задача не выполнена, /result возвращает 409
  const notReady = await invoke(api, {
    method: 'GET',
    url: `/jobs/${created.json.job_id}/result`
  });
  assert.equal(notReady.status, 409);
});

test('Worker rejects unauthorized requests without valid QStash signature', async () => {
  const store = createMemoryStore();
  const worker = createWorkerHandler({
    ...store,
    verifySignature: async () => false
  });

  const res = await invoke(worker, {
    method: 'POST',
    url: '/process',
    body: { job_id: 'j1', url: 'https://example.com' }
  });

  assert.equal(res.status, 401);
});

test('Worker processes job once and handles duplicate delivery idempotently', async () => {
  const store = createMemoryStore();
  await store.createJob({ id: 'job-idem', url: 'https://example.com' });

  let scrapeCalls = 0;
  const worker = createWorkerHandler({
    ...store,
    verifySignature: async () => true,
    scrapePage: async () => {
      scrapeCalls += 1;
      return { title: `Run #${scrapeCalls}`, mode: 'generic', quotes: [] };
    }
  });

  const first = await invoke(worker, {
    method: 'POST',
    url: '/process',
    body: { job_id: 'job-idem', url: 'https://example.com' }
  });
  assert.equal(first.status, 200);
  assert.equal(first.json.status, 'done');
  assert.equal(scrapeCalls, 1);

  // Повторная доставка того же job_id не должна заново парсить или менять результат
  const duplicate = await invoke(worker, {
    method: 'POST',
    url: '/process',
    body: { job_id: 'job-idem', url: 'https://example.com' }
  });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.json.idempotent, true);
  assert.equal(scrapeCalls, 1);
  assert.equal(store.map.get('job-idem').result_json.title, 'Run #1');
});

test('Worker transitions job to failed when scraper throws', async () => {
  const store = createMemoryStore();
  await store.createJob({ id: 'job-err', url: 'https://nonexistent.invalid' });

  const worker = createWorkerHandler({
    ...store,
    verifySignature: async () => true,
    scrapePage: async () => {
      throw new Error('net::ERR_NAME_NOT_RESOLVED');
    }
  });

  const res = await invoke(worker, {
    method: 'POST',
    url: '/process',
    body: { job_id: 'job-err', url: 'https://nonexistent.invalid' }
  });

  assert.equal(res.status, 200);
  assert.equal(res.json.status, 'failed');
  assert.equal(store.map.get('job-err').status, 'failed');
  assert.match(store.map.get('job-err').error_message, /ERR_NAME_NOT_RESOLVED/);
});
