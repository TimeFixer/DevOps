import { neon } from '@neondatabase/serverless';

let cachedSql = null;

export function getSql() {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is not configured');
  }
  if (!cachedSql) {
    cachedSql = neon(process.env.DATABASE_URL);
  }
  return cachedSql;
}

export async function createJob({ id, url }) {
  const sql = getSql();
  const rows = await sql`
    INSERT INTO jobs (id, url, status)
    VALUES (${id}, ${url}, 'queued')
    RETURNING id, url, status, created_at, updated_at
  `;
  return rows[0];
}

export async function getJobById(id) {
  const sql = getSql();
  const rows = await sql`
    SELECT id, url, status, result_json, error_message, attempts, created_at, updated_at
    FROM jobs
    WHERE id = ${id}
    LIMIT 1
  `;
  return rows[0] || null;
}

export async function markJobRunning(id) {
  const sql = getSql();
  const rows = await sql`
    UPDATE jobs
    SET status = 'running',
        attempts = attempts + 1,
        updated_at = NOW()
    WHERE id = ${id} AND status != 'done'
    RETURNING id, status, attempts
  `;
  return rows[0] || null;
}

export async function markJobDone(id, resultObj) {
  const sql = getSql();
  const payload = JSON.stringify(resultObj);
  const rows = await sql`
    UPDATE jobs
    SET status = 'done',
        result_json = ${payload}::jsonb,
        error_message = NULL,
        updated_at = NOW()
    WHERE id = ${id} AND status != 'done'
    RETURNING id, status
  `;
  return rows[0] || null;
}

export async function markJobFailed(id, errorMessage) {
  const sql = getSql();
  const safeError = String(errorMessage || 'Unknown scraper error').slice(0, 1000);
  const rows = await sql`
    UPDATE jobs
    SET status = 'failed',
        error_message = ${safeError},
        updated_at = NOW()
    WHERE id = ${id} AND status != 'done'
    RETURNING id, status
  `;
  return rows[0] || null;
}
