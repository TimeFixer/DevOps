# Runbook: Quotes Scraper (Cloud Async + Observability)

## 1. Архитектура и ключевые точки

| Компонент | URL / Хост | Роль |
|---|---|---|
| Frontend (`quotes-scraper-web`) | `https://quotes-scraper-web.vercel.app` | React SPA, отправка задач и опрос статуса; браузерная телеметрия идёт через `/sentry-tunnel` |
| API (`quotes-scraper-api`) | `https://quotes-scraper-api.vercel.app` | Приём `POST /jobs`, выдача статуса/результата, deep `/health`, прокси `/sentry-tunnel` |
| Worker (`quotes-scraper-worker`) | `https://dev-ops-ruby-five.vercel.app` | Обработка задач из Upstash QStash (Playwright/Chromium), запись в Neon, отправка heartbeat |
| БД | Neon PostgreSQL (`DATABASE_URL`) | Таблицы `jobs` и `service_control` (флаг инцидента) |
| Очередь | Upstash QStash | Асинхронная доставка задач с проверкой подписи (`upstash-signature`) |
| Observability | GlitchTip (`http://localhost:8000` / `https://unplowed-truce-zipping.ngrok-free.dev`) | Issues, Performance (traces/spans), Uptime Monitors |
| Почта алертов | Mailpit (`http://localhost:8025`, SMTP `:1025`) | Приём email-уведомлений об ошибках и падении мониторов |

## 2. Мониторинг и алертинг

* **Ошибки (Issues):** перехватываются во всех трёх компонентах (`component: frontend | api | worker`) с тегами `environment`, `release`, `job_id`, `operation`, `job_status`.
* **Трассировка (Performance):** сквозные транзакции (`traceLifecycle: 'static'`) по цепочке `ui.submit_job` → `api.create_job` (`queue.publish`) → `worker.consume` (`scraper.fetch`, `result.store`) → `ui.poll_result`.
* **Uptime API (GET):** проверка `GET https://quotes-scraper-api.vercel.app/health` каждые 60 с, ожидаемый код `200`.
* **Uptime Worker (Heartbeat):** интервал 120 с; воркер шлёт `POST` на `GLITCHTIP_HEARTBEAT_URL` при вызове `GET /health` и после выполнения задач.
* **Алерты:** правило в GlitchTip (`Project Alerts`, 1 event / 1 min + Uptime) отправляет письма в Mailpit (`http://localhost:8025`).

## 3. Первичная диагностика (Triage)

1. Открыть **GlitchTip → Issues / Uptime Monitors** (`http://localhost:8000`) и **Mailpit** (`http://localhost:8025`), зафиксировать время начала инцидента и затронутый компонент.
2. Проверить доступность эндпоинтов:
   ```bash
   curl -i [https://quotes-scraper-api.vercel.app/health](https://quotes-scraper-api.vercel.app/health)
   curl -i [https://dev-ops-ruby-five.vercel.app/health](https://dev-ops-ruby-five.vercel.app/health)
