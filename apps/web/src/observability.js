import * as Sentry from '@sentry/react';

const API_BASE = (import.meta.env.VITE_API_URL || 'http://localhost:3001').replace(/\/$/, '');
const SENSITIVE_KEY_RE = /(secret|token|password|cookie|auth|html)/i;

function scrubBrowserEvent(event) {
  if (!event) return event;
  if (event.request) {
    delete event.request.cookies;
    if (event.request.headers) {
      delete event.request.headers.Authorization;
      delete event.request.headers.authorization;
      delete event.request.headers.Cookie;
      delete event.request.headers.cookie;
    }
  }
  if (event.extra && typeof event.extra === 'object') {
    for (const key of Object.keys(event.extra)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        event.extra[key] = '[Filtered]';
      }
    }
  }
  return event;
}

export function initFrontendObservability() {
  const dsn = import.meta.env.VITE_SENTRY_DSN || '';
  if (!dsn) return;

  const sampleRateRaw = import.meta.env.VITE_SENTRY_TRACES_SAMPLE_RATE;
  const tracesSampleRate = sampleRateRaw !== undefined ? Number(sampleRateRaw) : 1.0;

  Sentry.init({
    dsn,
    tunnel: `${API_BASE}/sentry-tunnel`,
    environment: import.meta.env.VITE_SENTRY_ENVIRONMENT || import.meta.env.MODE || 'production',
    release: import.meta.env.VITE_APP_RELEASE || 'quotes-scraper@1.0.0',
    tracesSampleRate: Number.isFinite(tracesSampleRate) ? tracesSampleRate : 1.0,
    sendDefaultPii: false,
    autoSessionTracking: false,
    initialScope: {
      tags: { component: 'frontend' }
    },
    beforeSend: scrubBrowserEvent,
    traceLifecycle: 'static',
    beforeSendTransaction: scrubBrowserEvent
  });
}

export { Sentry };
