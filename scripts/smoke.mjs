import { loadEnvFile } from '../packages/shared/src/env.js';

loadEnvFile();

const apiUrl = (process.env.API_URL || '').replace(/\/$/, '');
const targetUrl = process.env.SMOKE_URL || 'https://quotes.toscrape.com/js';
const timeoutSec = Number(process.env.SMOKE_TIMEOUT_SEC || 90);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  if (!apiUrl) {
    throw new Error('API_URL is not set. Specify API_URL in .env or environment.');
  }

  console.log(`[smoke] Target API: ${apiUrl}`);
  console.log(`[smoke] Submitting URL: ${targetUrl}`);

  const createRes = await fetch(`${apiUrl}/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: targetUrl })
  });

  const createBody = await createRes.json().catch(() => ({}));
  if (createRes.status !== 202 || !createBody.job_id) {
    throw new Error(`Expected 202 + job_id, got ${createRes.status}: ${JSON.stringify(createBody)}`);
  }

  const jobId = createBody.job_id;
  console.log(`[smoke] Created job_id=${jobId} (status=${createBody.status})`);

  const deadline = Date.now() + timeoutSec * 1000;
  let finalState = null;

  while (Date.now() < deadline) {
    const statusRes = await fetch(`${apiUrl}/jobs/${encodeURIComponent(jobId)}`);
    const statusBody = await statusRes.json().catch(() => ({}));

    if (!statusRes.ok) {
      throw new Error(`Status check failed (${statusRes.status}): ${JSON.stringify(statusBody)}`);
    }

    console.log(`[smoke] status=${statusBody.status}`);

    if (statusBody.status === 'done') {
      finalState = statusBody;
      break;
    }

    if (statusBody.status === 'failed') {
      throw new Error(`Job failed: ${statusBody.error || 'unknown error'}`);
    }

    await sleep(2000);
  }

  if (!finalState) {
    throw new Error(`Timed out after ${timeoutSec}s waiting for job ${jobId}`);
  }

  const resultRes = await fetch(`${apiUrl}/jobs/${encodeURIComponent(jobId)}/result`);
  const resultBody = await resultRes.json().catch(() => ({}));

  if (resultRes.status !== 200 || !resultBody.result || typeof resultBody.result !== 'object') {
    throw new Error(`Invalid result response (${resultRes.status}): ${JSON.stringify(resultBody)}`);
  }

  const { title, mode, counts } = resultBody.result;
  console.log(`[smoke] SUCCESS: mode=${mode}, title="${title}", counts=${JSON.stringify(counts)}`);
}

main().catch((err) => {
  console.error(`[smoke] FAILED: ${err.message}`);
  process.exit(1);
});
