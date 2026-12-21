import { Receiver } from '@upstash/qstash';
import { getJobById, markJobRunning, markJobDone, markJobFailed } from '@quotes/shared/db';
import { validateTargetUrl } from '@quotes/shared/validate';
import { scrapePage } from './scrape.js';

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

async function readRawBody(req) {
  if (!req.readableEnded) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (chunks.length > 0) return Buffer.concat(chunks).toString('utf8');
  }
  if (typeof req.body === 'string') return req.body;
  if (req.body && typeof req.body === 'object') return JSON.stringify(req.body);
  return '';
}

async function verifySignature(req, rawBody) {
  if (process.env.LOCAL_ASYNC === '1' && !process.env.VERCEL && req.headers['x-local-dev'] === '1') {
    return true;
  }

  const signature = req.headers['upstash-signature'];
  if (!signature) return false;

  const receiver = new Receiver({
    currentSigningKey: process.env.QSTASH_CURRENT_SIGNING_KEY,
    nextSigningKey: process.env.QSTASH_NEXT_SIGNING_KEY
  });

  return receiver.verify({ signature, body: rawBody });
}

export function createWorkerHandler(deps = {}) {
  const dbGet = deps.getJobById || getJobById;
  const dbRun = deps.markJobRunning || markJobRunning;
  const dbDone = deps.markJobDone || markJobDone;
  const dbFail = deps.markJobFailed || markJobFailed;
  const runScraper = deps.scrapePage || scrapePage;
  const checkSig = deps.verifySignature || verifySignature;

  return async function workerHandler(req, res) {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (req.method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, { status: 'ok', service: 'quotes-cloud-worker' });
    }

    if (req.method !== 'POST') {
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    const rawBody = await readRawBody(req);
    let verified = false;
    try {
      verified = await checkSig(req, rawBody);
    } catch (err) {
      console.error('[worker] signature check error:', err.message);
    }
    if (!verified) {
      return sendJson(res, 401, { error: 'Invalid QStash signature' });
    }

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return sendJson(res, 400, { error: 'Invalid JSON body' });
    }

    const jobId = payload?.job_id;
    const targetUrl = payload?.url;
    if (!jobId || !targetUrl) {
      return sendJson(res, 400, { error: 'Missing job_id or url' });
    }

    const existing = await dbGet(jobId);
    if (!existing) {
      return sendJson(res, 404, { error: 'Job not found' });
    }

    // Идемпотентность: повторная доставка уже выполненного job_id не перезаписывает результат
    if (existing.status === 'done') {
      return sendJson(res, 200, { ok: true, idempotent: true, job_id: jobId });
    }

    const valid = validateTargetUrl(targetUrl);
    if (!valid.ok) {
      await dbFail(jobId, valid.error);
      return sendJson(res, 200, { ok: false, status: 'failed', error: valid.error });
    }

    await dbRun(jobId);

    try {
      const result = await runScraper(valid.url);
      await dbDone(jobId, result);
      return sendJson(res, 200, { ok: true, status: 'done', job_id: jobId });
    } catch (err) {
      const msg = err?.message || 'Scraper execution failed';
      console.error(`[worker] job ${jobId} failed:`, msg);
      await dbFail(jobId, msg);
      // Возвращаем 200 после фиксации failed, чтобы QStash не гонял битый URL по кругу
      return sendJson(res, 200, { ok: false, status: 'failed', job_id: jobId, error: msg });
    }
  };
}

export default createWorkerHandler();
