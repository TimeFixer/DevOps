import * as Sentry from '@sentry/node';

const SENSITIVE_HEADER_RE = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|upstash-signature)$/i;
const SENSITIVE_KEY_RE = /(secret|token|password|passwd|api[_-]?key|cookie|auth|signature|html)/i;
const HTML_SNIPPET_RE = /<!doctype\s+html|<html[\s>]/i;

let initialized = false;

function sanitizeValue(value, depth = 0) {
  if (depth > 5 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (HTML_SNIPPET_RE.test(value)) return '[Filtered HTML]';
    return value.length > 1000 ? `${value.slice(0, 1000)}…` : value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const clean = {};
    for (const [k, v] of Object.entries(value)) {
      clean[k] = SENSITIVE_KEY_RE.test(k) ? '[Filtered]' : sanitizeValue(v, depth + 1);
    }
    return clean;
  }
  return value;
}

export function scrubEvent(event) {
  if (!event) return event;

  if (event.request) {
    if (event.request.headers && typeof event.request.headers === 'object') {
      const cleanHeaders = {};
      for (const [k, v] of Object.entries(event.request.headers)) {
        if (!SENSITIVE_HEADER_RE.test(k)) {
          cleanHeaders[k] = v;
        }
      }
      event.request.headers = cleanHeaders;
    }
    delete event.request.cookies;
    if (event.request.data) {
      event.request.data = sanitizeValue(event.request.data);
    }
  }

  if (event.extra) {
    event.extra = sanitizeValue(event.extra);
  }

  if (event.breadcrumbs) {
    event.breadcrumbs = event.breadcrumbs.map((b) => ({
      ...b,
      data: b.data ? sanitizeValue(b.data) : b.data
    }));
  }

  return event;
}

export function parseDsn(dsn) {
  if (!dsn) return null;
  try {
    const u = new URL(dsn);
    const projectId = u.pathname.replace(/^\/+|\/+$/g, '');
    if (!u.username || !projectId) return null;
    return {
      origin: `${u.protocol}//${u.host}`,
      publicKey: u.username,
      projectId
    };
  } catch {
    return null;
  }
}

export function getRelease() {
  return (
    process.env.SENTRY_RELEASE ||
    process.env.VERCEL_GIT_COMMIT_SHA ||
    'quotes-scraper@1.0.0'
  );
}

export function getEnvironment() {
  return (
    process.env.SENTRY_ENVIRONMENT ||
    process.env.VERCEL_ENV ||
    process.env.NODE_ENV ||
    'development'
  );
}

export function getTracesSampleRate() {
  const raw = process.env.SENTRY_TRACES_SAMPLE_RATE;
  const parsed = raw !== undefined ? Number(raw) : 1.0;
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 1.0;
}

export function initNodeObservability(component) {
  if (initialized) return;
  initialized = true;

  const dsn = process.env.SENTRY_DSN || '';
  if (!dsn) return;

  Sentry.init({
    dsn,
    environment: getEnvironment(),
    release: getRelease(),
    tracesSampleRate: getTracesSampleRate(),
    sendDefaultPii: false,
    autoSessionTracking: false,
    initialScope: {
      tags: { component }
    },
    beforeSend: scrubEvent,
    traceLifecycle: 'static',
    beforeSendTransaction: scrubEvent
  });
}

export function runWithTrace({ sentryTrace, baggage } = {}, fn) {
  return Sentry.withIsolationScope(() => {
    if (sentryTrace) {
      return Sentry.continueTrace({ sentryTrace, baggage }, fn);
    }
    return fn();
  });
}

export function setJobContext({ component, jobId, operation, status }) {
  if (component) Sentry.setTag('component', component);
  if (jobId) Sentry.setTag('job_id', jobId);
  if (operation) Sentry.setTag('operation', operation);
  if (status) Sentry.setTag('job_status', status);
}

export function getOutgoingTrace() {
  const data = Sentry.getTraceData();
  return {
    sentryTrace: data['sentry-trace'] || null,
    baggage: data.baggage || null
  };
}

export async function flushObservability(timeoutMs = 2000) {
  if (!process.env.SENTRY_DSN) return;
  await Sentry.flush(timeoutMs).catch(() => {});
}

export { Sentry };
