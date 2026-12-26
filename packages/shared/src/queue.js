import { Client } from '@upstash/qstash';

export async function enqueueJob({ job_id, url, trace = null }) {
  const workerUrl = process.env.WORKER_URL;
  if (!workerUrl) {
    throw new Error('WORKER_URL is not configured');
  }

  const payload = trace?.sentryTrace ? { job_id, url, trace } : { job_id, url };

  // Только для локальной разработки (make dev)
  if (process.env.LOCAL_ASYNC === '1' && !process.env.VERCEL) {
    setImmediate(() => {
      fetch(workerUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-local-dev': '1' },
        body: JSON.stringify(payload)
      }).catch((err) => {
        console.error('[local-queue] failed to dispatch to worker:', err.message);
      });
    });
    return { messageId: `local-${job_id}` };
  }

  if (!process.env.QSTASH_TOKEN) {
    throw new Error('QSTASH_TOKEN is not configured');
  }

  const client = new Client({
    token: process.env.QSTASH_TOKEN,
    ...(process.env.QSTASH_URL ? { baseUrl: process.env.QSTASH_URL } : {})
  });

  return client.publishJSON({
    url: workerUrl,
    body: payload,
    retries: 2,
    deduplicationId: job_id
  });
}
