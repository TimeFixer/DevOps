SHELL := /bin/bash

ifneq (,$(wildcard .env))
include .env
export
endif

.PHONY: install dev lint test deploy smoke logs clean migrate

# 1. Установка зависимостей всех воркспейсов
install:
	npm install

# 2. Локальный запуск API + Worker + Frontend (без необходимости деплоя)
dev:
	node scripts/dev.mjs

# 3. Статический анализ кода (ESLint)
lint:
	npm run lint

# 4. Юнит- и интеграционные тесты (Node test runner)
test:
	node --test tests/*.test.mjs

# 5. Применение SQL-миграции в Neon Postgres
migrate:
	node packages/shared/src/migrate.js

# 6. Деплой миграций, воркера, API и фронтенда в Vercel
deploy: migrate
	@echo "==> Deploying worker..."
	cd apps/worker && npx vercel --prod --yes
	@echo "==> Deploying API..."
	cd apps/api && npx vercel --prod --yes
	@echo "==> Deploying web..."
	cd apps/web && npx vercel --prod --yes
	@echo "Deployment complete."

# 7. End-to-end smoke-тест публичного API (exit != 0 при ошибке)
smoke:
	node scripts/smoke.mjs

# 8. Просмотр логов API и воркера в Vercel
logs:
	@echo "==> Recent API logs:"
	cd apps/api && npx vercel logs --limit 30 || true
	@echo "==> Recent Worker logs:"
	cd apps/worker && npx vercel logs --limit 30 || true

# 9. Очистка артефактов сборки и временных файлов
clean:
	rm -rf apps/web/dist apps/web/.vite .smoke-tmp
	find . -name "*.log" -type f -delete

# 10. Воспроизводимый инцидент: перевод /health API в 503 + генерация события ошибки
incident:
	node scripts/incident.mjs start

# 11. Восстановление сервиса после инцидента + отправка heartbeat воркера
recover:
	node scripts/incident.mjs recover

# 12. Комплексная проверка восстановления (API /health + Worker /health + E2E smoke)
verify-recovery:
	node scripts/incident.mjs verify

# 13. Разовая отправка heartbeat воркера через /health
heartbeat:
	node scripts/incident.mjs heartbeat

# 14. Периодический heartbeat воркера для демонстрации Up/Down монитора
heartbeat-loop:
	node scripts/incident.mjs heartbeat-loop
