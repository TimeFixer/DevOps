import http from 'node:http';
import { spawn } from 'node:child_process';
import { loadEnvFile } from '../packages/shared/src/env.js';
import apiHandler from '../apps/api/src/handler.js';
import workerHandler from '../apps/worker/src/handler.js';

loadEnvFile();

const apiPort = Number(process.env.LOCAL_API_PORT || 3001);
const workerPort = Number(process.env.LOCAL_WORKER_PORT || 3002);
const webPort = 5173;

// В режиме make dev гоняем очередь локально, не трогая продакшен-воркер
process.env.LOCAL_ASYNC = '1';
process.env.FRONTEND_ORIGIN = `http://localhost:${webPort}`;
process.env.WORKER_URL = `http://127.0.0.1:${workerPort}/process`;

const apiServer = http.createServer((req, res) => {
  apiHandler(req, res).catch((err) => {
    console.error('[dev:api] unhandled error:', err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: 'Internal server error' }));
    }
  });
});

const workerServer = http.createServer((req, res) => {
  workerHandler(req, res).catch((err) => {
    console.error('[dev:worker] unhandled error:', err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: 'Internal worker error' }));
    }
  });
});

apiServer.listen(apiPort, '127.0.0.1', () => {
  console.log(`[dev] API listening on http://localhost:${apiPort}`);
});

workerServer.listen(workerPort, '127.0.0.1', () => {
  console.log(`[dev] Worker listening on http://127.0.0.1:${workerPort}/process`);
});

const webProc = spawn(
  'npm',
  ['run', 'dev', '--workspace=@quotes/web', '--', '--port', String(webPort), '--strictPort'],
  {
    stdio: 'inherit',
    env: {
      ...process.env,
      VITE_API_URL: `http://localhost:${apiPort}`
    }
  }
);

function shutdown() {
  console.log('\n[dev] Shutting down...');
  webProc.kill('SIGTERM');
  apiServer.close();
  workerServer.close();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
