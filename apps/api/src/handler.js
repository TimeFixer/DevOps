import crypto from 'node:crypto';
import { createJob, getJobById, markJobFailed } from '@quotes/shared/db';
import { validateTargetUrl } from '@quotes/shared/validate';
import { enqueueJob } from '@quotes/shared/queue';

function applyCors(req, res) {
  const allowedOrigin = (process.env.FRONTEND_ORIGIN || '').replace(/\/$/, '');
  const reqOrigin = (req.headers.origin || '').replace(/\/$/, '');

  res.setHeader('Vary', 'Origin');
  if (allowedOrigin && reqOrigin && reqOrigin === allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
}

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body || '{}');

  const chunks = [];
  for await (const chunk of req) {
  chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }

  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

export function createApiHandler(deps = {}) {
  const dbCreate = deps.createJob || createJob;
  const dbGet = deps.getJobById || getJobById;
  const dbFail = deps.markJobFailed || markJobFailed;
  const queuePublish = deps.enqueueJob || enqueueJob;

  return async function apiHandler(req, res) {
    applyCors(req, res);

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      return res.end();
    }

    const urlObj = new URL(req.url, 'http://localhost');
    const pathname = urlObj.pathname.replace(/\/+$/, '') || '/';

    if (req.method === 'GET' && (pathname === '/' || pathname === '/health')) {
      return sendJson(res, 200, { status: 'ok', service: 'quotes-cloud-api' });
    }

    // POST /jobs
    if (req.method === 'POST' && pathname === '/jobs') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON payload' });
      }

      const check = validateTargetUrl(body?.url);
      if (!check.ok) {
        return sendJson(res, 400, { error: check.error });
      }

      const jobId = crypto.randomUUID();
      try {
        await dbCreate({ id: jobId, url: check.url });
      } catch (err) {
        console.error('[api] failed to insert job:', err);
        return sendJson(res, 503, { error: 'Database unavailable' });
      }

      try {
        await queuePublish({ job_id: jobId, url: check.url });
      } catch (err) {
        console.error('[api] failed to enqueue job:', err);
        await dbFail(jobId, `Queue publish failed: ${err.message}`).catch(() => {});
        return sendJson(res, 503, { error: 'Failed to enqueue job', job_id: jobId });
      }

      return sendJson(res, 202, {
        job_id: jobId,
        status: 'queued',
        url: check.url
      });
    }

    // GET /jobs/:id/result
    const resultMatch = pathname.match(/^\/jobs\/([^/]+)\/result$/);
    if (req.method === 'GET' && resultMatch) {
      const jobId = decodeURIComponent(resultMatch[1]);
      let job;
      try {
        job = await dbGet(jobId);
      } catch (err) {
        console.error('[api] db error:', err);
        return sendJson(res, 503, { error: 'Database unavailable' });
      }

      if (!job) {
        return sendJson(res, 404, { error: 'Job not found' });
      }
      if (job.status === 'failed') {
        return sendJson(res, 422, {
          job_id: job.id,
          status: 'failed',
          error: job.error_message || 'Scraping failed'
        });
      }
      if (job.status !== 'done') {
        return sendJson(res, 409, {
          job_id: job.id,
          status: job.status,
          error: 'Result is not ready yet'
        });
      }

      return sendJson(res, 200, {
        job_id: job.id,
        status: 'done',
        url: job.url,
        result: job.result_json
      });
    }

    // GET /jobs/:id
    const jobMatch = pathname.match(/^\/jobs\/([^/]+)$/);
    if (req.method === 'GET' && jobMatch) {
      const jobId = decodeURIComponent(jobMatch[1]);
      let job;
      try {
        job = await dbGet(jobId);
      } catch (err) {
        console.error('[api] db error:', err);
        return sendJson(res, 503, { error: 'Database unavailable' });
      }

      if (!job) {
        return sendJson(res, 404, { error: 'Job not found' });
      }

      return sendJson(res, 200, {
        job_id: job.id,
        url: job.url,
        status: job.status,
        error: job.error_message || null,
        attempts: job.attempts,
        created_at: job.created_at,
        updated_at: job.updated_at
      });
    }

    return sendJson(res, 404, { error: 'Route not found' });
  };
}

export default createApiHandler();
