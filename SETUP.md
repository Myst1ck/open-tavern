# accounts (open-tavern) — LOCAL

Date: 2026-12-12. Stack: React 19 + Vite 6 frontend (pnpm), FastAPI backend (uv + Python 3.13, uvicorn --reload).

## Quick start

- Backend (auto-reload): `cd backend && uv sync --extra dev && OPEN_TAVERN_DB=/tmp/opencode-up-accounts.db .venv/bin/uvicorn open_tavern.api.main:app --host 127.0.0.1 --port 8000 --reload`
- Frontend (HMR): `cd frontend && pnpm install --frozen-lockfile && pnpm run dev -- --host 0.0.0.0 --port 5173` (dev URL is `/tavern/`, proxied to 127.0.0.1:8000)
- Managed runs: `/up` starts both detached; state in `/tmp/opencode-up-accounts.{pid,frontend.pid,log,frontend.log,db}`.

## Stop / logs

- `/up stop`, `/up logs`
- Raw: `kill -TERM -- -$(cat /tmp/opencode-up-accounts.pid)` (backend group) and `kill -TERM -- -$(cat /tmp/opencode-up-accounts.frontend.pid)` (frontend group); logs: `tail -60 /tmp/opencode-up-accounts.log`, `tail -60 /tmp/opencode-up-accounts.frontend.log`

## Health checks

- `curl -sS -o /dev/null -w "%{http_code}" http://127.0.0.1:8000/sessions` → 200
- `curl -sS -o /dev/null -w "%{http_code}" http://127.0.0.1:5173/tavern/` → 200

## Env vars (names only)

- `OPENAI_API_KEY` optional (OpenAI features 503 without it), `OPENAI_BASE_URL` (default https://api.openai.com/v1), `OPENAI_MODEL` (default gpt-4o-mini)
- `OPEN_TAVERN_DB` optional (local run: /tmp/opencode-up-accounts.db), `OPEN_TAVERN_ALLOWED_ORIGINS` (default http://localhost:5173), `OPEN_TAVERN_PROXY_TARGET` (frontend→backend, default 127.0.0.1:8000)

## Ports

- Backend 127.0.0.1:8000; frontend 0.0.0.0:5173 → http://localhost:5173/tavern/

## Gotchas

- pnpm 11.22.0 exact (packageManager pin).
- Frontend dev base path is `/tavern/`, not root (README's localhost URL is stale).
- Backend pytest/ruff need `uv sync --extra dev`; plain `.venv` lacks pytest.
- Something external probes `GET /health` on :8000 and gets 404 — no `/health` route exists (compose healthcheck uses `/sessions`); harmless, ignore unless you add the route.
- Prod: `docker-compose.yml` builds backend+frontend images (VITE_BASE=/) — use only with Docker/Podman, not in this local run.