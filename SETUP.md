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

## Tailscale-only installable app (loopback backend)

Prerequisite: existing loopback backend, e.g. `127.0.0.1:8000`; keep Tailscale running. Use a dedicated frontend port and an unused HTTPS port.

1. Build production assets under the install path:

   ```bash
   cd frontend
   VITE_BASE=/open-tavern/ pnpm run build
   ```

2. Start a preview on loopback only. Pin the dedicated port: Vite 6.4.3 has `--strictPort`, so refuse fallback if 15173 is occupied:

   ```bash
   VITE_BASE=/open-tavern/ pnpm exec vite preview --host 127.0.0.1 --port 15173 --strictPort
   ```

   Keep this process running. Vite preview reuses the configured backend proxy and strips `/open-tavern/` for `/open-tavern/sessions`, `/open-tavern/world`, and `/open-tavern/images`.

3. In another terminal, confirm port 8445 is free, then publish only `/open-tavern/`:

   ```bash
   ss -lnt 'sport = :8445'  # must print only the header
   tailscale serve --bg --https=8445 --set-path /open-tavern http://127.0.0.1:15173/open-tavern
   ```

   This is Tailnet-only HTTPS; do not enable Funnel. `--bg` makes Serve resume after node/Tailscale restart; the frontend and backend processes do not auto-start.

4. Verify from a Tailscale-connected device using its current MagicDNS name (`<node>` placeholder):

   ```bash
   curl --fail --silent --show-error \
     https://<node>:8445/open-tavern/manifest.webmanifest
   curl --fail --silent --show-error \
     https://<node>:8445/open-tavern/sessions
   ```

   Expect JSON containing `start_url` and `scope` `/open-tavern/`, then a backend response. Open `https://<node>:8445/open-tavern/`, allow the service worker, then use the app's install control or browser menu. Reload once after first installation if needed.

**Targeted rollback:** save `tailscale serve get-config serve.json`, edit only the `/open-tavern` handler in that copy, then apply it with `tailscale serve set-config serve.json`. Verify with `tailscale serve status --json`. Do not use `tailscale serve reset` (it affects all Serve configuration). Stop the preview/backend processes separately.

**Persistence:** `--bg` persists the Serve handler across Tailscale/node restart. Installed apps retain their shortcut, but still require both loopback services and Serve to be running. A rebuilt service worker updates after reload; clearing browser data or uninstalling does not change Serve configuration.

## Gotchas

- The local dev base path is `/tavern/`, not `/`.
- Vite re-optimizes dependencies when configuration changes; if the browser reports a stale optimized chunk, reload once.
- The managed database is outside the Git worktree and is not migrated from earlier anonymous worktrees.
- Provider API keys remain browser-local; server-synced settings reject them.
- Existing `docker-compose.yml` is separate container deployment configuration and is not used by this local run.