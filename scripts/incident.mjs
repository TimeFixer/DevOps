import { spawnSync } from 'node:child_process';
import { loadEnvFile } from '../packages/shared/src/env.js';
import { setIncidentState } from '../packages/shared/src/db.js';

loadEnvFile();

const API_URL = (process.env.API_URL || 'https://quotes-scraper-api.vercel.app').replace(/\/$/, '');
const WORKER_URL = new URL(process.env.WORKER_URL || 'https://dev-ops-ruby-five.vercel.app').origin;

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, body };
}

async function startIncident(reasonArg) {
  const reason = reasonArg || 'Simulated API outage via make incident';
  const row = await setIncidentState(true, reason);
  console.log(`[incident] Flag ENABLED in Neon Postgres at ${row.updated_at}: "${row.reason}"`);

  const health = await fetchJson(`${API_URL}/health`);
  console.log(`[incident] GET ${API_URL}/health -> HTTP ${health.status} ${JSON.stringify(health.body)}`);
  if (health.status !== 503) {
    throw new Error(`Expected 503 from ${API_URL}/health during incident, got ${health.status}`);
  }

  const incidentId = `incident-${Date.now()}`;
  const errRes = await fetchJson(`${API_URL}/debug-error?job_id=${encodeURIComponent(incidentId)}`);
  console.log(`[incident] Triggered GlitchTip error event (${incidentId}) -> HTTP ${errRes.status}`);
  console.log('[incident] Check GlitchTip (http://localhost:8000) and Mailpit (http://localhost:8025) for alerts.');
}

async function recoverIncident() {
  const row = await setIncidentState(false, null);
  console.log(`[recover] Flag DISABLED in Neon Postgres at ${row.updated_at}`);

  const apiHealth = await fetchJson(`${API_URL}/health`);
  console.log(`[recover] GET ${API_URL}/health -> HTTP ${apiHealth.status} ${JSON.stringify(apiHealth.body)}`);
  if (apiHealth.status !== 200 || apiHealth.body?.status !== 'ok') {
    throw new Error(`API failed to recover: HTTP ${apiHealth.status}`);
  }

  const workerHealth = await fetchJson(`${WORKER_URL}/health`);
  console.log(`[recover] GET ${WORKER_URL}/health -> HTTP ${workerHealth.status} ${JSON.stringify(workerHealth.body)}`);
  if (workerHealth.status !== 200) {
    throw new Error(`Worker healthcheck failed: HTTP ${workerHealth.status}`);
  }
}

async function sendHeartbeatOnce() {
  const workerHealth = await fetchJson(`${WORKER_URL}/health`);
  console.log(`[heartbeat] GET ${WORKER_URL}/health -> HTTP ${workerHealth.status} ${JSON.stringify(workerHealth.body)}`);
  if (workerHealth.status !== 200 || !workerHealth.body?.heartbeat?.sent) {
    throw new Error(`Worker heartbeat was not sent: ${JSON.stringify(workerHealth.body)}`);
  }
}

async function runHeartbeatLoop() {
  const intervalSec = Number(process.env.HEARTBEAT_INTERVAL_SEC || 60);
  console.log(`[heartbeat-loop] Pinging ${WORKER_URL}/health every ${intervalSec}s (Ctrl+C to stop)`);
  for (;;) {
    try {
      await sendHeartbeatOnce();
    } catch (err) {
      console.error(`[heartbeat-loop] Warning: ${err.message}`);
    }
    await new Promise((r) => setTimeout(r, intervalSec * 1000));
  }
}

async function verifyRecovery() {
  console.log(`[verify] 1/3 Checking API health: ${API_URL}/health`);
  const apiHealth = await fetchJson(`${API_URL}/health`);
  if (apiHealth.status !== 200 || apiHealth.body?.status !== 'ok' || apiHealth.body?.incident !== false) {
    throw new Error(`API healthcheck failed: HTTP ${apiHealth.status} ${JSON.stringify(apiHealth.body)}`);
  }
  console.log('[verify] API health OK (HTTP 200)');

  console.log(`[verify] 2/3 Checking Worker health + heartbeat: ${WORKER_URL}/health`);
  const workerHealth = await fetchJson(`${WORKER_URL}/health`);
  if (workerHealth.status !== 200 || workerHealth.body?.status !== 'ok') {
    throw new Error(`Worker healthcheck failed: HTTP ${workerHealth.status} ${JSON.stringify(workerHealth.body)}`);
  }
  console.log(`[verify] Worker health OK (heartbeat=${JSON.stringify(workerHealth.body.heartbeat)})`);

  console.log('[verify] 3/3 Running end-to-end smoke test (POST /jobs -> worker -> result)...');
  const smoke = spawnSync('node', ['scripts/smoke.mjs'], {
    stdio: 'inherit',
    env: { ...process.env, API_URL }
  });
  if (smoke.status !== 0) {
    throw new Error(`Smoke test failed with exit code ${smoke.status}`);
  }

  console.log('[verify] RECOVERY VERIFIED: API, Worker, Heartbeat and E2E scraping pipeline are healthy.');
}

const [cmd, ...rest] = process.argv.slice(2);

const actions = {
  start: () => startIncident(rest.join(' ').trim()),
  recover: () => recoverIncident(),
  verify: () => verifyRecovery(),
  heartbeat: () => sendHeartbeatOnce(),
  'heartbeat-loop': () => runHeartbeatLoop()
};

if (!actions[cmd]) {
  console.error('Usage: node scripts/incident.mjs <start|recover|verify|heartbeat|heartbeat-loop> [reason]');
  process.exit(1);
}

actions[cmd]().catch((err) => {
  console.error(`[incident.mjs] FAILED: ${err.message}`);
  process.exit(1);
});
