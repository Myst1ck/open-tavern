# open-tavern (feat-dnd-theme-overhaul) — LOCAL

Date: 2026-12-12. Stack: React 19 + Vite 6 frontend (pnpm), FastAPI backend (uv + Python 3.13).

## Quick start

- Backend (auto-reload): `cd backend && uv sync --extra dev && .venv/bin/uvicorn open_tavern.api.main:app --host 127.0.0.1 --port 8000 --reload`
- Frontend (HMR): `cd frontend && pnpm run dev -- --host 0.0.0.0 --port 5173` (dev URL is `/tavern/`, proxied to 127.0.0.1:8000)
- Managed runs: `/up` starts both detached; state in `/tmp/opencode-up-feat-dnd-theme-overhaul.{pid,frontend.pid,log}`.

## Stop / logs

- `/up stop`, `/up logs`
- Raw: `kill -TERM -- -$(cat /tmp/opencode-up-feat-dnd-theme-overhaul.pid)` (and `.frontend.pid`); logs: `tail -60 /tmp/opencode-up-feat-dnd-theme-overhaul.log`

## Health checks

- `curl -sS -o /dev/null -w "%{http_code}" http://127.0.0.1:8000/sessions` → 200
- `curl -sS -o /dev/null -w "%{http_code}" http://127.0.0.1:5173/tavern/` → 200

## Env vars (names only)

- `OPENAI_API_KEY` optional (OpenAI features 503 without it), `OPENAI_BASE_URL` (default https://api.openai.com/v1), `OPENAI_MODEL` (default gpt-4o-mini)
- `OPEN_TAVERN_DB` optional (local run: /tmp/opencode-up-feat-dnd-theme-overhaul.db), `OPEN_TAVERN_ALLOWED_ORIGINS` (default http://localhost:5173), `OPEN_TAVERN_PROXY_TARGET` (frontend→backend, default 127.0.0.1:8000)

## Ports

- Backend 127.0.0.1:8000; frontend 0.0.0.0:5173 → http://localhost:5173/tavern/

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

- pnpm 11.22.0 exact (packageManager pin).
- Frontend dev base path is `/tavern/`, not root (README's localhost URL is stale).
- Backend pytest/ruff need `uv sync --extra dev`; plain `.venv` lacks pytest.
- Prod: no compose profile wired for local; `docker-compose.yml` builds backend+frontend images (VITE_BASE=/) — use only with Docker/Podman, not in this local run.