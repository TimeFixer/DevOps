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

export async function ensureServiceControlTable() {
  const sql = getSql();
  await sql`
    CREATE TABLE IF NOT EXISTS service_control (
      key TEXT PRIMARY KEY,
      active BOOLEAN NOT NULL DEFAULT FALSE,
      reason TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
}

export async function getIncidentState() {
  const sql = getSql();
  try {
    const rows = await sql`
      SELECT active, reason, updated_at
      FROM service_control
      WHERE key = 'api_incident'
      LIMIT 1
    `;
    if (!rows[0]) {
      return { active: false, reason: null, updated_at: null };
    }
    return {
      active: Boolean(rows[0].active),
      reason: rows[0].reason || null,
      updated_at: rows[0].updated_at || null
    };
  } catch (err) {
    if (err?.code === '42P01') {
      return { active: false, reason: null, updated_at: null };
    }
    throw err;
  }
}

export async function setIncidentState(active, reason = null) {
  const sql = getSql();
  await ensureServiceControlTable();
  const rows = await sql`
    INSERT INTO service_control (key, active, reason, updated_at)
    VALUES ('api_incident', ${Boolean(active)}, ${reason}, NOW())
    ON CONFLICT (key) DO UPDATE
      SET active = EXCLUDED.active,
          reason = EXCLUDED.reason,
          updated_at = NOW()
    RETURNING key, active, reason, updated_at
  `;
  return rows[0];
}
