# open-tavern — LOCAL (auto-reload)

Date: 2026-12-18. Worktree: `fix-accounts` (branch `fix/accounts`). Stack: FastAPI backend (uv) + React 19 / Vite 6 frontend (pnpm).

## Quick start

- Backend: `cd backend && OPEN_TAVERN_DB=/tmp/opencode-up-open-tavern.db uv run uvicorn open_tavern.api.main:app --host 0.0.0.0 --port 8000`
- Frontend: `cd frontend && VITE_BASE=/tavern/ pnpm run dev -- --host 0.0.0.0 --port 5173`
- Managed run: `/up` starts both detached; state in `/tmp/opencode-up-open-tavern.{pid,frontend.pid,log,frontend.log}`.

## Stop / logs

- Managed: `/up stop`, `/up logs`
- Raw stop: `kill -TERM -- -$(ps -o pgid= -p "$(cat /tmp/opencode-up-open-tavern.pid)" | tr -d ' ')` (same for the frontend PID file)
- Raw logs: `tail -60 /tmp/opencode-up-open-tavern.log`, `tail -60 /tmp/opencode-up-open-tavern.frontend.log`

## Health checks

- `curl -sS -o /dev/null -w "%{http_code}" http://127.0.0.1:8000/health` → 200
- `curl -sS -o /dev/null -w "%{http_code}" http://127.0.0.1:5173/tavern/` → 200
- `curl -sS -o /dev/null -w "%{http_code}" http://127.0.0.1:8000/sessions` → 401 without a token (expected)

## Env vars (names only)

- `OPEN_TAVERN_DB` — SQLite path; managed local run uses `/tmp/opencode-up-open-tavern.db` (never inside the git tree).
- `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL` — optional generation provider settings.
- `OPEN_TAVERN_ALLOWED_ORIGINS` — optional; default `http://localhost:5173` (Vite proxies the API, so CORS rarely matters).
- `OPEN_TAVERN_PROXY_TARGET` — frontend proxy target; default `http://127.0.0.1:8000`.
- `VITE_BASE` — frontend base path; managed local run uses `/tavern/`.
- `OPEN_TAVERN_TRUST_PROXY` — optional; unset by default.

## Ports / URLs

- Backend: `0.0.0.0:8000` · Frontend: `0.0.0.0:5173`
- Local app: `http://127.0.0.1:5173/tavern/` · Tailscale: `http://muninn.tail7c13f3.ts.net:5173/tavern/`

## Gotchas

- Vite `allowedHosts` already includes `muninn` and `muninn.tail7c13f3.ts.net` (see `frontend/vite.config.ts`).
- Kill stale runs by process group; old runs from other worktrees (main checkout, `feat-site-accounts`) may still hold 5173/8000.
- Frontend dev must run from `frontend/` (pnpm manifest lookup).