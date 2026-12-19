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
- `OPEN_TAVERN_CREDENTIALS_KEY` — optional Fernet key for synced account API keys (see below). Unset/invalid = browser-only mode.

## Account API key sync (OPEN_TAVERN_CREDENTIALS_KEY)

Text/image API keys saved from account Settings can be synced to the signed-in
account so a clean browser resolves them without re-entry. The database stores
only Fernet ciphertext bound to account, slot, provider and normalized
destination; the deployment key never lives in the DB.

- **Generate the key** (once per deployment):
  `cd backend && uv run python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"`
- **Provision it separately from the database and its backups**: set
  `OPEN_TAVERN_CREDENTIALS_KEY` in the server environment only. Never commit
  it, never store it beside `OPEN_TAVERN_DB`, and do not include it in DB
  backup archives — a DB-only leak must not yield usable keys.
- **Key loss**: losing the key makes stored keys undecryptable. There is no
  recovery path; users must re-enter their keys in Settings. The server never
  falls back to plaintext.
- **Manual rotation**: rotating the key requires users to re-save (replace)
  every stored key; there is no rotation UI or automation.
- **Unset or invalid key**: credential sync is disabled; the app runs in
  browser-only mode (keys stay in each browser, never uploaded).
- **HTTPS requirement**: synced keys traverse the browser-to-app and
  app-to-provider links; deploy behind HTTPS only. Never expose the app over
  plain HTTP when sync is enabled.
- **Operator/server trust**: encryption protects against a database-only
  leak. A compromised or malicious operator of the running server can read
  usable credentials from memory. Only run on hosts you trust.

## Ports / URLs

- Backend: `0.0.0.0:8000` · Frontend: `0.0.0.0:5173`
- Local app: `http://127.0.0.1:5173/tavern/` · Tailscale: `http://muninn.tail7c13f3.ts.net:5173/tavern/`

## Gotchas

- Vite `allowedHosts` already includes `muninn` and `muninn.tail7c13f3.ts.net` (see `frontend/vite.config.ts`).
- Kill stale runs by process group; old runs from other worktrees (main checkout, `feat-site-accounts`) may still hold 5173/8000.
- Frontend dev must run from `frontend/` (pnpm manifest lookup).