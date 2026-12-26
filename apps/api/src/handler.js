import crypto from 'node:crypto';
import { createJob, getJobById, markJobFailed, getIncidentState } from '@quotes/shared/db';
import { validateTargetUrl } from '@quotes/shared/validate';
import { enqueueJob } from '@quotes/shared/queue';
import {
  Sentry,
  initNodeObservability,
  runWithTrace,
  setJobContext,
  getOutgoingTrace,
  flushObservability,
  parseDsn
} from '@quotes/shared/observability';

initNodeObservability('api');

function applyCors(req, res) {
  const allowedOrigin = (process.env.FRONTEND_ORIGIN || '').replace(/\/$/, '');
  const reqOrigin = (req.headers.origin || '').replace(/\/$/, '');

  res.setHeader('Vary', 'Origin');
  if (allowedOrigin && reqOrigin && reqOrigin === allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, sentry-trace, baggage');
  }
}

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

async function readRawText(req) {
  if (!req.readableEnded) {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    if (chunks.length > 0) return Buffer.concat(chunks).toString('utf8');
  }
  if (typeof req.body === 'string') return req.body;
  if (Buffer.isBuffer(req.body)) return req.body.toString('utf8');
  if (req.body && typeof req.body === 'object') return JSON.stringify(req.body);
  return '';
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const raw = await readRawText(req);
  return raw ? JSON.parse(raw) : {};
}

async function forwardSentryEnvelope(req, res) {
  const parsed = parseDsn(process.env.SENTRY_DSN);
  if (!parsed) {
    return sendJson(res, 200, { forwarded: false });
  }

  try {
    let raw = await readRawText(req);
    if (!raw) return sendJson(res, 400, { error: 'Empty envelope' });

    const nl = raw.indexOf('\n');
    if (nl > 0) {
      try {
        const header = JSON.parse(raw.slice(0, nl));
        header.dsn = process.env.SENTRY_DSN;
        raw = `${JSON.stringify(header)}${raw.slice(nl)}`;
      } catch {
        // Оставляем исходный заголовок, если не JSON
      }
    }

    const upstreamUrl = `${parsed.origin}/api/${parsed.projectId}/envelope/?sentry_key=${encodeURIComponent(parsed.publicKey)}&sentry_version=7`;
    const upstream = await fetch(upstreamUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-sentry-envelope' },
      body: raw
    });

    res.statusCode = upstream.ok ? 200 : upstream.status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ forwarded: upstream.ok, status: upstream.status }));
  } catch (err) {
    console.error('[api] sentry-tunnel error:', err.message);
    sendJson(res, 502, { error: 'Tunnel forwarding failed' });
  }
}

export function createApiHandler(deps = {}) {
  const dbCreate = deps.createJob || createJob;
  const dbGet = deps.getJobById || getJobById;
  const dbFail = deps.markJobFailed || markJobFailed;
  const queuePublish = deps.enqueueJob || enqueueJob;
  const hasCustomDeps = Object.keys(deps).length > 0;
  const checkHealth = deps.checkHealth || (
    !hasCustomDeps && process.env.DATABASE_URL
      ? getIncidentState
      : async () => ({ active: false, reason: null })
  );

  return async function apiHandler(req, res) {
    applyCors(req, res);

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      return res.end();
    }

    const urlObj = new URL(req.url, 'http://localhost');
    const pathname = urlObj.pathname.replace(/\/+$/, '') || '/';

    if (req.method === 'POST' && pathname === '/sentry-tunnel') {
      return forwardSentryEnvelope(req, res);
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/health')) {
      try {
        const incident = await checkHealth();
        if (incident?.active) {
          return sendJson(res, 503, {
            status: 'degraded',
            service: 'quotes-cloud-api',
            incident: true,
            reason: incident.reason || 'Incident simulation active',
            updated_at: incident.updated_at || null
          });
        }
        return sendJson(res, 200, {
          status: 'ok',
          service: 'quotes-cloud-api',
          incident: false
        });
      } catch (err) {
        console.error('[api] healthcheck failed:', err.message);
        setJobContext({ component: 'api', jobId: 'healthcheck', operation: 'api.health', status: 'failed' });
        Sentry.captureException(err);
        await flushObservability();
        return sendJson(res, 503, {
          status: 'error',
          service: 'quotes-cloud-api',
          error: 'Database healthcheck failed'
        });
      }
    }

    const incomingTrace = {
      sentryTrace: req.headers['sentry-trace'],
      baggage: req.headers.baggage
    };

    try {
      // Демонстрация серверной ошибки со stack trace (п. 4 ТЗ)
      if (req.method === 'GET' && pathname === '/debug-error') {
        const jobId = urlObj.searchParams.get('job_id') || 'debug-api-error';
        return await runWithTrace(incomingTrace, async () => {
          setJobContext({
            component: 'api',
            jobId,
            operation: 'api.debug_error',
            status: 'failed'
          });
          const err = new Error('Simulated backend API error for observability test');
          Sentry.captureException(err);
          await flushObservability();
          return sendJson(res, 500, { error: err.message, job_id: jobId });
        });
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

        return await runWithTrace(incomingTrace, async () => {
          return Sentry.startSpan(
            {
              name: 'api.create_job',
              op: 'api.create_job',
              forceTransaction: true,
              attributes: {
                job_id: jobId,
                component: 'api',
                operation: 'api.create_job',
                job_status: 'queued'
              }
            },
            async (rootSpan) => {
              setJobContext({
                component: 'api',
                jobId,
                operation: 'api.create_job',
                status: 'queued'
              });

              try {
                await dbCreate({ id: jobId, url: check.url });
              } catch (err) {
                console.error('[api] failed to insert job:', err);
                setJobContext({ component: 'api', jobId, operation: 'api.create_job', status: 'failed' });
                rootSpan.setAttribute('job_status', 'failed');
                Sentry.captureException(err);
                return sendJson(res, 503, { error: 'Database unavailable' });
              }

              try {
                await Sentry.startSpan(
                  {
                    name: 'queue.publish',
                    op: 'queue.publish',
                    attributes: {
                      job_id: jobId,
                      component: 'api',
                      operation: 'queue.publish',
                      job_status: 'queued'
                    }
                  },
                  async () => {
                    setJobContext({
                      component: 'api',
                      jobId,
                      operation: 'queue.publish',
                      status: 'queued'
                    });
                    const trace = getOutgoingTrace();
                    await queuePublish({ job_id: jobId, url: check.url, trace });
                  }
                );
              } catch (err) {
                console.error('[api] failed to enqueue job:', err);
                setJobContext({ component: 'api', jobId, operation: 'queue.publish', status: 'failed' });
                rootSpan.setAttribute('job_status', 'failed');
                Sentry.captureException(err);
                await dbFail(jobId, `Queue publish failed: ${err.message}`).catch(() => {});
                return sendJson(res, 503, { error: 'Failed to enqueue job', job_id: jobId });
              }

              return sendJson(res, 202, {
                job_id: jobId,
                status: 'queued',
                url: check.url
              });
            }
          );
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
          setJobContext({ component: 'api', jobId, operation: 'api.get_result', status: 'failed' });
          Sentry.captureException(err);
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
          setJobContext({ component: 'api', jobId, operation: 'api.get_job', status: 'failed' });
          Sentry.captureException(err);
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
    } finally {
      await flushObservability();
    }
  };
}

export default createApiHandler();
