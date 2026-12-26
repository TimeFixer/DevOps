import { Receiver } from '@upstash/qstash';
import { getJobById, markJobRunning, markJobDone, markJobFailed } from '@quotes/shared/db';
import { validateTargetUrl } from '@quotes/shared/validate';
import {
  Sentry,
  initNodeObservability,
  runWithTrace,
  setJobContext,
  flushObservability
} from '@quotes/shared/observability';
import { scrapePage } from './scrape.js';

initNodeObservability('worker');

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

async function sendHeartbeat() {
  const heartbeatUrl = (process.env.GLITCHTIP_HEARTBEAT_URL || '').trim();
  if (!heartbeatUrl) return { sent: false, reason: 'not_configured' };

  try {
    const res = await fetch(heartbeatUrl, {
      method: 'POST',
      signal: AbortSignal.timeout(5000)
    });
    return { sent: res.ok, status: res.status };
  } catch (err) {
    console.error('[worker] heartbeat error:', err.message);
    return { sent: false, error: err.message };
  }
}

export function createWorkerHandler(deps = {}) {
  const dbGet = deps.getJobById || getJobById;
  const dbRun = deps.markJobRunning || markJobRunning;
  const dbDone = deps.markJobDone || markJobDone;
  const dbFail = deps.markJobFailed || markJobFailed;
  const runScraper = deps.scrapePage || scrapePage;
  const checkSig = deps.verifySignature || verifySignature;
  const hasCustomDeps = Object.keys(deps).length > 0;
  const pingHeartbeat = deps.sendHeartbeat || (
    !hasCustomDeps ? sendHeartbeat : async () => ({ sent: false, reason: 'mocked' })
  );

  return async function workerHandler(req, res) {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (req.method === 'GET' && pathname === '/health') {
      const heartbeat = await pingHeartbeat();
      return sendJson(res, 200, {
        status: 'ok',
        service: 'quotes-cloud-worker',
        heartbeat
      });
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

    const traceHeaders = payload?.trace || {
      sentryTrace: req.headers['sentry-trace'],
      baggage: req.headers.baggage
    };

    try {
      return await runWithTrace(traceHeaders, async () => {
        return Sentry.startSpan(
          {
            name: 'worker.consume',
            op: 'worker.consume',
            forceTransaction: true,
            attributes: {
              job_id: jobId,
              component: 'worker',
              operation: 'worker.consume',
              job_status: 'running'
            }
          },
          async (rootSpan) => {
            setJobContext({
              component: 'worker',
              jobId,
              operation: 'worker.consume',
              status: 'running'
            });

            const existing = await dbGet(jobId);
            if (!existing) {
              return sendJson(res, 404, { error: 'Job not found' });
            }

            // Идемпотентность: повторная доставка уже выполненного job_id не перезаписывает результат
            if (existing.status === 'done') {
              rootSpan.setAttribute('job_status', 'done');
              rootSpan.setAttribute('idempotent_skip', true);
              return sendJson(res, 200, { ok: true, idempotent: true, job_id: jobId });
            }

            const valid = validateTargetUrl(targetUrl);
            if (!valid.ok) {
              setJobContext({
                component: 'worker',
                jobId,
                operation: 'worker.consume',
                status: 'failed'
              });
              rootSpan.setAttribute('job_status', 'failed');
              await dbFail(jobId, valid.error);
              return sendJson(res, 200, { ok: false, status: 'failed', error: valid.error });
            }

            await dbRun(jobId);

            try {
              const result = await Sentry.startSpan(
                {
                  name: 'scraper.fetch',
                  op: 'scraper.fetch',
                  attributes: {
                    job_id: jobId,
                    component: 'worker',
                    operation: 'scraper.fetch',
                    job_status: 'running'
                  }
                },
                async () => {
                  setJobContext({
                    component: 'worker',
                    jobId,
                    operation: 'scraper.fetch',
                    status: 'running'
                  });
                  return runScraper(valid.url);
                }
              );

              await Sentry.startSpan(
                {
                  name: 'result.store',
                  op: 'result.store',
                  attributes: {
                    job_id: jobId,
                    component: 'worker',
                    operation: 'result.store',
                    job_status: 'done'
                  }
                },
                async () => {
                  setJobContext({
                    component: 'worker',
                    jobId,
                    operation: 'result.store',
                    status: 'done'
                  });
                  await dbDone(jobId, result);
                }
              );

              await pingHeartbeat();
              rootSpan.setAttribute('job_status', 'done');
              return sendJson(res, 200, { ok: true, status: 'done', job_id: jobId });
            } catch (err) {
              const msg = err?.message || 'Scraper execution failed';
              console.error(`[worker] job ${jobId} failed:`, msg);
              setJobContext({
                component: 'worker',
                jobId,
                operation: 'scraper.fetch',
                status: 'failed'
              });
              rootSpan.setAttribute('job_status', 'failed');
              Sentry.captureException(err, {
                tags: {
                  component: 'worker',
                  job_id: jobId,
                  operation: 'scraper.fetch',
                  job_status: 'failed'
                },
                extra: {
                  target_url: valid.url,
                  reason: msg
                }
              });
              await dbFail(jobId, msg);
              return sendJson(res, 200, { ok: false, status: 'failed', job_id: jobId, error: msg });
            }
          }
        );
      });
    } finally {
      await flushObservability();
    }
  };
}

export default createWorkerHandler();
