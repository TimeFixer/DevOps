import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { initFrontendObservability, Sentry } from './observability.js';
import App from './App.jsx';
import './styles.css';

initFrontendObservability();

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <Sentry.ErrorBoundary
      fallback={({ error, resetError }) => (
        <main className="container">
          <section className="card">
            <h2>Необработанная ошибка интерфейса</h2>
            <p className="error-box">{error?.message || 'Unexpected UI error'}</p>
            <button type="button" className="btn" onClick={resetError}>
              Восстановить интерфейс
            </button>
          </section>
        </main>
      )}
    >
      <App />
    </Sentry.ErrorBoundary>
  </StrictMode>
);
