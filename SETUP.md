# feat-site-accounts — LOCAL (auto-reload)

Date: 2026-12-12. Stack: FastAPI backend (uv + Python 3.13+) with React 19 + Vite 6 frontend (pnpm).

## Quick start

- Backend: `cd backend && uv run uvicorn open_tavern.api.main:app --host 127.0.0.1 --port 8000`
- Frontend: `cd frontend && pnpm run dev -- --host 0.0.0.0 --port 5173`
- Managed run: `/up` starts both detached; state uses `/tmp/opencode-up-feat-site-accounts.{pid,frontend.pid,log,frontend.log}`.

## Stop / logs

- Managed: `/up stop`, `/up logs`
- Raw local stop: `kill -TERM -- -$(cat /tmp/opencode-up-feat-site-accounts.pid)` and `kill -TERM -- -$(cat /tmp/opencode-up-feat-site-accounts.frontend.pid)`
- Raw logs: `tail -60 /tmp/opencode-up-feat-site-accounts.log` and `tail -60 /tmp/opencode-up-feat-site-accounts.frontend.log`

## Health checks

- `curl -sS -o /dev/null -w "%{http_code}" http://127.0.0.1:8000/health` → 200
- `curl -sS -o /dev/null -w "%{http_code}" http://127.0.0.1:5173/tavern/` → 200
- `curl -sS -o /dev/null -w "%{http_code}" http://127.0.0.1:8000/sessions` → 401 without authentication (expected)

## Env vars (names only)

- `OPENAI_API_KEY` optional for provider-backed generation; absent server settings use no key.
- `OPENAI_BASE_URL` optional; default `https://api.openai.com/v1`.
- `OPENAI_MODEL` optional; default `gpt-4o-mini`.
- `OPEN_TAVERN_DB` optional; managed local run uses `/tmp/opencode-up-feat-site-accounts.db`.
- `OPEN_TAVERN_ALLOWED_ORIGINS` optional; default `http://localhost:5173`.
- `OPEN_TAVERN_PROXY_TARGET` frontend-only; defaults to `http://127.0.0.1:8000`.
- `VITE_BASE` frontend build/serve base; managed local run uses `/tavern/`.
- `OPEN_TAVERN_TRUST_PROXY` optional; default unset; enable only when the proxy correctly supplies `X-Forwarded-For`.

## Ports

- Backend: `127.0.0.1:8000`
- Frontend: `0.0.0.0:5173`
- Local app: `http://localhost:5173/tavern/`

## Gotchas

- The local dev base path is `/tavern/`, not `/`.
- Vite re-optimizes dependencies when configuration changes; if the browser reports a stale optimized chunk, reload once.
- The managed database is outside the Git worktree and is not migrated from earlier anonymous worktrees.
- Provider API keys remain browser-local; server-synced settings reject them.
- Existing `docker-compose.yml` is separate container deployment configuration and is not used by this local run.