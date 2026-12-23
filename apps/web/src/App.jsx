import { useEffect, useRef, useState } from 'react';
import { Sentry } from './observability.js';

const API_BASE = (import.meta.env.VITE_API_URL || 'http://localhost:3001').replace(/\/$/, '');
const POLL_INTERVAL_MS = 2000;
const POLL_TIMEOUT_MS = 90_000;

const PRESETS = [
  { label: 'Quotes (Scroll, 100)', url: 'https://quotes.toscrape.com/scroll' },
  { label: 'Quotes (JS)', url: 'https://quotes.toscrape.com/js' },
  { label: 'Example.com', url: 'https://example.com' },
  { label: 'Ошибочный URL (failed)', url: 'https://nonexistent.invalid' }
];

const STATUS_LABELS = {
  queued: 'В очереди (queued)',
  running: 'Выполняется (running)',
  done: 'Готово (done)',
  failed: 'Ошибка (failed)'
};

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(new DOMException('Aborted', 'AbortError'));
        },
        { once: true }
      );
    }
  });
}

function CrashTrigger({ shouldCrash }) {
  if (shouldCrash) {
    throw new Error('Simulated unhandled React frontend error for GlitchTip');
  }
  return null;
}

export default function App() {
  const [url, setUrl] = useState('https://quotes.toscrape.com/js');
  const [jobId, setJobId] = useState(null);
  const [status, setStatus] = useState(null);
  const [jobMeta, setJobMeta] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [triggerCrash, setTriggerCrash] = useState(false);

  const abortRef = useRef(null);

  function stopPolling() {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  }

  useEffect(() => stopPolling, []);

  async function fetchJson(path, options = {}) {
    let response;
    try {
      response = await fetch(`${API_BASE}${path}`, options);
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      throw new Error(`Сетевая ошибка при обращении к API (${API_BASE}): ${err.message}`);
    }

    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }

    if (!response.ok) {
      const detail = data?.error || `HTTP ${response.status}`;
      throw new Error(`Ошибка API (${response.status}): ${detail}`);
    }

    return data;
  }

  async function startPolling(id, traceData) {
    const controller = new AbortController();
    abortRef.current = controller;
    const deadline = Date.now() + POLL_TIMEOUT_MS;

    const runPoll = () =>
      Sentry.startSpan(
        {
          name: 'ui.poll_result',
          op: 'ui.poll_result',
          forceTransaction: true,
          attributes: {
            job_id: id,
            component: 'frontend',
            operation: 'ui.poll_result',
            job_status: 'queued'
          }
        },
        async (span) => {
          Sentry.setTag('component', 'frontend');
          Sentry.setTag('job_id', id);
          Sentry.setTag('operation', 'ui.poll_result');
          Sentry.setTag('job_status', 'queued');

          try {
            await sleep(500, controller.signal);

            while (!controller.signal.aborted) {
              if (Date.now() > deadline) {
                span.setAttribute('job_status', 'failed');
                Sentry.setTag('job_status', 'failed');
                setStatus('failed');
                setError('Превышен общий таймаут ожидания результата (90 сек). Попробуйте повторить запрос.');
                return;
              }

              const state = await fetchJson(`/jobs/${encodeURIComponent(id)}`, {
                signal: controller.signal
              });

              setStatus(state.status);
              setJobMeta(state);
              span.setAttribute('job_status', state.status);
              Sentry.setTag('job_status', state.status);

              if (state.status === 'done') {
                const payload = await fetchJson(`/jobs/${encodeURIComponent(id)}/result`, {
                  signal: controller.signal
                });
                setResult(payload.result);
                setError(null);
                return;
              }

              if (state.status === 'failed') {
                setError(state.error || 'Скрапер завершился с ошибкой.');
                return;
              }

              await sleep(POLL_INTERVAL_MS, controller.signal);
            }
          } catch (err) {
            if (err.name === 'AbortError') return;
            span.setAttribute('job_status', 'failed');
            Sentry.setTag('job_status', 'failed');
            Sentry.captureException(err);
            setStatus('failed');
            setError(err.message);
          } finally {
            if (abortRef.current === controller) {
              abortRef.current = null;
            }
          }
        }
      );

    if (traceData?.['sentry-trace']) {
      await Sentry.continueTrace(
        { sentryTrace: traceData['sentry-trace'], baggage: traceData.baggage },
        runPoll
      );
    } else {
      await runPoll();
    }
  }

  async function submitJob(targetUrl) {
    stopPolling();
    setSubmitting(true);
    setError(null);
    setResult(null);
    setJobMeta(null);
    setJobId(null);
    setStatus(null);

    let created = null;
    let traceData = null;

    try {
      await Sentry.startSpan(
        {
          name: 'ui.submit_job',
          op: 'ui.submit_job',
          forceTransaction: true,
          attributes: {
            component: 'frontend',
            operation: 'ui.submit_job',
            job_status: 'queued'
          }
        },
        async (span) => {
          Sentry.setTag('component', 'frontend');
          Sentry.setTag('operation', 'ui.submit_job');
          Sentry.setTag('job_status', 'queued');

          traceData = Sentry.getTraceData();
          const headers = { 'Content-Type': 'application/json' };
          if (traceData?.['sentry-trace']) headers['sentry-trace'] = traceData['sentry-trace'];
          if (traceData?.baggage) headers.baggage = traceData.baggage;

          created = await fetchJson('/jobs', {
            method: 'POST',
            headers,
            body: JSON.stringify({ url: targetUrl.trim() })
          });

          span.setAttribute('job_id', created.job_id);
          Sentry.setTag('job_id', created.job_id);
        }
      );

      setJobId(created.job_id);
      setStatus(created.status || 'queued');
      setSubmitting(false);
      await startPolling(created.job_id, traceData);
    } catch (err) {
      Sentry.setTag('component', 'frontend');
      Sentry.setTag('operation', 'ui.submit_job');
      Sentry.setTag('job_status', 'failed');
      Sentry.captureException(err);
      setStatus('failed');
      setError(err.message);
      setSubmitting(false);
    }
  }

  function handleSubmit(e) {
    e.preventDefault();
    if (!url.trim()) {
      setError('Введите URL перед запуском.');
      return;
    }
    submitJob(url);
  }

  const isActive = submitting || status === 'queued' || status === 'running';

  return (
    <main className="container">
      <CrashTrigger shouldCrash={triggerCrash} />

      <section className="card">
        <h1>Cloud Async Scraper</h1>
        <p className="subtitle">
          Асинхронный парсинг через очередь Upstash QStash, отдельный headless-воркер и Neon Postgres.
        </p>

        <form onSubmit={handleSubmit}>
          <div className="form-row">
            <input
              className="url-input"
              type="url"
              required
              placeholder="https://quotes.toscrape.com/js"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              disabled={isActive}
            />
            <button className="btn" type="submit" disabled={isActive}>
              {isActive ? 'В работе…' : 'Запустить'}
            </button>
          </div>
        </form>

        <div className="presets">
          <span>Примеры:</span>
          {PRESETS.map((preset) => (
            <button
              key={preset.url}
              type="button"
              className="preset-btn"
              disabled={isActive}
              onClick={() => setUrl(preset.url)}
            >
              {preset.label}
            </button>
          ))}
          <button
            type="button"
            className="preset-btn"
            onClick={() => {
              Sentry.setTag('job_id', jobId || 'ui-unhandled-error');
              Sentry.setTag('operation', 'ui.render');
              Sentry.setTag('job_status', 'failed');
              setTriggerCrash(true);
            }}
          >
            Тест ошибки UI
          </button>
        </div>
      </section>

      {(status || error) && (
        <section className="card">
          <div className="status-bar">
            <strong>Состояние задачи</strong>
            {status && (
              <span className={`badge badge-${status}`}>
                {STATUS_LABELS[status] || status}
              </span>
            )}
          </div>

          {jobId && (
            <div className="meta">
              <div><strong>job_id:</strong> <code>{jobId}</code></div>
              {jobMeta?.attempts > 0 && <div><strong>Попыток воркера:</strong> {jobMeta.attempts}</div>}
            </div>
          )}

          {error && (
            <div className="error-box" role="alert">
              <span>{error}</span>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => submitJob(url)}
                disabled={submitting}
              >
                Повторить запрос
              </button>
            </div>
          )}
        </section>
      )}

      {result && (
        <section className="card">
          <h2>{result.title || 'Результат скрапинга'}</h2>
          <div className="meta">
            <div><strong>URL:</strong> {result.finalUrl || result.url}</div>
            <div><strong>HTTP:</strong> {result.httpStatus} · <strong>Время:</strong> {result.scrapedAt}</div>
            {result.description && <div><strong>Описание:</strong> {result.description}</div>}
          </div>

          {result.mode === 'quotes' && Array.isArray(result.quotes) && result.quotes.length > 0 ? (
            <>
              <h3 className="section-title">Найденные цитаты ({result.quotes.length})</h3>
              <div className="quotes-grid">
                {result.quotes.map((q, idx) => (
                  <article key={`${q.author}-${idx}`} className="quote-card">
                    <p className="quote-text">{q.text}</p>
                    <div className="quote-author">— {q.author || 'Неизвестный автор'}</div>
                    {q.tags?.length > 0 && (
                      <div className="tags">
                        {q.tags.map((tag) => (
                          <span key={tag} className="tag">#{tag}</span>
                        ))}
                      </div>
                    )}
                  </article>
                ))}
              </div>
            </>
          ) : (
            <>
              {result.headings?.length > 0 && (
                <>
                  <h3 className="section-title">Заголовки ({result.headings.length})</h3>
                  <ul className="list">
                    {result.headings.map((h, idx) => <li key={idx}>{h}</li>)}
                  </ul>
                </>
              )}

              {result.paragraphs?.length > 0 && (
                <>
                  <h3 className="section-title">Основные фрагменты текста</h3>
                  <ul className="list">
                    {result.paragraphs.map((p, idx) => <li key={idx}>{p}</li>)}
                  </ul>
                </>
              )}

              {result.links?.length > 0 && (
                <>
                  <h3 className="section-title">Ссылки ({result.links.length})</h3>
                  <ul className="list">
                    {result.links.slice(0, 10).map((l, idx) => (
                      <li key={idx}>
                        <a href={l.href} target="_blank" rel="noreferrer">{l.text}</a>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </>
          )}

          <details className="raw-json">
            <summary>Показать сырой JSON</summary>
            <pre>{JSON.stringify(result, null, 2)}</pre>
          </details>
        </section>
      )}
    </main>
  );
}
