# Open Tavern — SETUP / Bring-Up Playbook

Authoritative bring-up doc. Fresh machine → follow this. Generated 2026-08-28 by `/up`. Refreshed 2026-09-08 by `/up` — verified bring-up, all endpoints 200. Refreshed 2026-09-11 — auth/bind/proxy env vars, compose runtime, migration runner documented. Refreshed 2026-09-20 — SELinux `:Z` volume, uid 10001 ownership fix, token requirement under compose, frontend `Created`-state quirk. Refreshed 2026-09-20 (later) — backend host port now binds Tailscale IP (not loopback), CORS middleware order fix, podman-compose stale-image gotcha. Refreshed 2026-09-20 — start flow now world generation (textarea → Generate World → preview → Accept) before character creation. Refreshed 2026-09-21 — frontend image build chain fixed (pnpm pin, Node 22 base, workspace COPY, .dockerignore, preview CMD); both images rebuilt, endpoints 200. Refreshed 2026-09-21 (later) — start flow is now home → worldgen (**Forge your world**) → character → play; world generation moved off the home screen to a dedicated step entered via the **Create new tale** card. Refreshed 2026-09-21 (local mode) — local start documented with root `.env` sourcing (backend has no `.env` loader); uvicorn :8000 + vite :5173 verified 200. Refreshed 2026-09-21 (proxy architecture) — bearer-token auth removed from frontend; backend binds `127.0.0.1:8000` (localhost-only), Vite on `0.0.0.0:5173` proxies `/sessions` + `/world` to backend, tailnet devices reach frontend only. Refreshed 2026-09-21 (PWA) — installable app: header install button (desktop), Share → Add to Home Screen (iOS), NetworkFirst cache for `GET /sessions` + `/world` (300s TTL), update toast, secure-context requirement (Tailscale HTTPS / localhost). Refreshed 2026-10-10 (local) — local re-verified (stack already running): app served under `/tavern/` base (`GET /` → 302 → `/tavern/` → 200); `/tavern/sessions` + `/tavern/world` proxy variants documented; root `.env` sourcing added to Start. Refreshed 2026-12-11 (local, muninn) — detached `/up local` run: sibling worktree (`feat/settings-overhaul`) stack stopped with user approval, this worktree's backend :8000 + vite :5173 started detached with pid/log files under `/tmp` (see "Local mode — detached").

## Architecture

| Layer    | Tech                             | Port | Notes                              |
| -------- | -------------------------------- | ---- | ---------------------------------- |
| Backend  | Python 3.13+ / FastAPI / uvicorn | 8000 | API + game engine + SQLite         |
| Frontend | React 19 / Vite 6 / TypeScript   | 5173 | Chat UI (vite preview, built dist) |
| Storage  | SQLite (stdlib `sqlite3`)        | —    | File `backend/open_tavern.db`      |
| AI       | OpenAI-compatible chat client    | —    | BYO key, see env vars              |

Docker/Podman available. No separate DB/cache/queue services. Two containers total.

## Services

| Service  | Access URL                    | Health endpoint                                   | Healthy response                       |
| -------- | ----------------------------- | ------------------------------------------------- | -------------------------------------- |
| Backend  | http://127.0.0.1:8000         | `GET /sessions` → 200                             | JSON array of session summaries        |
| Backend  | http://127.0.0.1:8000/docs    | `GET /docs` → 200                                 | Swagger UI                             |
| Frontend | http://<host-ip>:5173/tavern/ | `GET /tavern/` → 200 (`GET /` → 302 → `/tavern/`) | Vite-served HTML (app base `/tavern/`) |

Backend binds `127.0.0.1` by default (`OPEN_TAVERN_BIND_HOST`, loopback only); frontend dev server binds `0.0.0.0`. Reachable at `http://localhost:<port>` locally. **Proxy architecture:** the frontend Vite server proxies `/sessions`, `/world`, and `/images` (plus `/tavern/sessions`, `/tavern/world`, and `/tavern/images`, `/tavern` prefix stripped) to `http://127.0.0.1:8000`, so remote (tailnet) browsers talk to the frontend origin only — the backend is never exposed off-host and no bearer token is used. Tailnet is the trust boundary.

Note: no root `/` API route — `/` on :8000 returns 404 by design. Use `/sessions` or `/docs` for health.

## Environment Variables

### Backend (read from process env; no `.env` file loader — export or run with env)

| Variable                      | Default                     | Required | Description                                                                                                                                                            |
| ----------------------------- | --------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENAI_API_KEY`              | —                           | no       | Server-default text-generation key (Server provider). Optional — app starts without it; AI calls return 503 until set (env or app config)                              |
| `OPENAI_BASE_URL`             | `https://api.openai.com/v1` | no       | Server-default provider base URL (Server provider). Env-only — `X-Base-Url` header honored only with a user key or a local/loopback URL; named providers never accept a URL |
| `OPENAI_MODEL`                | `gpt-4o-mini`               | no       | Server-default model to call                                                                                                                                          |
| `OPEN_TAVERN_DB`              | `open_tavern.db`            | no       | SQLite file path (relative to cwd)                                                                                                                                     |
| `OPEN_TAVERN_BIND_HOST`       | `127.0.0.1`                 | no       | uvicorn bind host. Compose sets `0.0.0.0` (container network); host port binds the machine's Tailscale IP (see Production runtime)                                     |
| `OPEN_TAVERN_TRUST_PROXY`     | — (unset)                   | no       | `=1` trusts `X-Forwarded-For` for rate-limit client keys. Default off — header ignored                                                                                 |
| `OPEN_TAVERN_ALLOWED_ORIGINS` | `http://localhost:3000`     | no       | Comma-separated CORS origins. Not needed under the proxy architecture — the browser only talks to the frontend origin (same-origin), so no cross-origin requests occur |

### Frontend (`.env` file, `frontend/.env`, copy of `frontend/.env.example`)

| Variable            | Default            | Required | Description                                                                                                                                                                                                                                               |
| ------------------- | ------------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VITE_API_BASE_URL` | `""` (same-origin) | no       | Backend base URL. Default empty → requests go to the page origin and Vite proxies `/sessions` + `/world` + `/images` (and `/tavern/*` variants) to `http://127.0.0.1:8000`. Override only for non-proxied setups. Key present in `.env.example` as commented-out line |

Backend has no `.env` file — export vars or run with env. `OPENAI_API_KEY` optional — app boots without it; AI features (character generation, GM narration) fail with 503 until key set via env or app config (Settings menu). A loopback/private Base URL (keyless local model, e.g. Ollama `http://localhost:11434/v1`) needs no key. Named providers (OpenAI, OpenRouter) and image generation are configured per-browser in the Settings tab — see README. Note: `podman-compose` reads a root `.env` for variable interpolation — that is compose-level, not a backend loader.

## Install

Prereqs: Python 3.13+, [uv](https://docs.astral.sh/uv/), Node 20+.

```bash
# backend
cd backend
uv sync --extra dev          # creates .venv, installs fastapi/uvicorn/pytest

# frontend
cd frontend
npm install
cp .env.example .env          # only if .env missing
```

## Start

```bash
# backend (terminal 1) — from repo root
set -a; source .env; set +a      # root .env (OPENAI_BASE_URL, allowed origins) — backend has no .env loader
cd backend
.venv/bin/uvicorn open_tavern.api.main:app --host 127.0.0.1 --port 8000
# optional hot reload: add --reload

# frontend (terminal 2) — from frontend/
cd frontend
npm run dev -- --host 0.0.0.0 --port 5173
# app URL: http://localhost:5173/tavern/ — Vite base defaults to /tavern/ (VITE_BASE override);
# GET / on :5173 redirects (302) to /tavern/
```

On brain both services run as systemd user units, enabled at login
(`systemctl --user status open-tavern-backend open-tavern-dev`):

- `open-tavern-backend.service` — uvicorn :8000, loads root `.env` via
  `EnvironmentFile`, `Restart=on-failure`.
- `open-tavern-dev.service` — vite :5173.

Restart one with `systemctl --user restart <unit>`. Do not run a second copy on
the same port.

### Local mode — detached (`/up local` on muninn)

`/up local` starts both services detached (`setsid`, logs appended, stdin
closed). State lives under `/tmp`, never in the git tree:

| Item              | Path                                                          |
| ----------------- | ------------------------------------------------------------- |
| Backend pid file  | `/tmp/opencode-up-settings-session-menu.pid` (uvicorn reloader, pgid leader) |
| Frontend pid file | `/tmp/opencode-up-settings-session-menu.frontend.pid` (pnpm → vite, pgid leader) |
| Log (both apps)   | `/tmp/opencode-up-settings-session-menu.log`                  |

Stop both:

```bash
kill -TERM -- -$(cat /tmp/opencode-up-settings-session-menu.pid) \
              -$(cat /tmp/opencode-up-settings-session-menu.frontend.pid)
```

Health: `curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:8000/sessions` → `200`;
`http://127.0.0.1:5173/tavern/` → `200` (`/` → `302`).

Gotchas:

- Only one stack can own :8000/:5173. On 2026-12-11 a sibling worktree
  (`feat/settings-overhaul`) held both ports; it was stopped (user-approved)
  before this worktree's stack started. Before assuming the pid files are
  yours, check `ss -ltnp` for foreign PIDs.
- No root `.env` exists right now; the backend boots without it (AI features
  503 until a key is set via env or the in-app Settings menu). The launcher
  sources a root `.env` when present (`set -a; . ./.env; set +a`).
- `tailscale serve` maps `/open-tavern` → `127.0.0.1:5173`, so the tailnet URL
  always serves whichever stack owns :5173.

**No auth needed.** Backend binds loopback (`127.0.0.1`). The Vite dev server
proxies `/sessions`, `/world`, `/images`, and their `/tavern/*` variants to the backend, so the browser only ever talks
to the frontend origin. Do not bind the backend to `0.0.0.0` — that would expose
the API to the network.

### Start flow (UI)

Phases: **home → worldgen → character → play**. World generation is a dedicated
step, not part of the home screen.

1. **Home** — the home screen shows the saved tales list and a **Create new tale** card. Settings live in the **Settings** tab (⚙), not on the home screen. No session exists yet.
2. **World generation** — click **Create new tale** to open the dedicated
   world-generation step, titled **Forge your world**. Describe a world in the
   textarea and click **Generate World**, or click **Surprise me** for a random
   world. The AI returns a theme + premise in a preview card. Leaving this step
   discards the generated world.
3. **Refine or accept** — **Generate Again** rerolls the world; **Accept** creates
   the session and advances to character creation.
4. **Character creation** — describe the character; the AI generates a D&D 5e
   sheet. Going back to world generation abandons the pending session and resets
   character progress.
5. **Play** — type actions; the GM narrates and the engine resolves `[CHECK:...]`
   rolls.

## Docker / Podman

> Uses Podman (not Docker). `podman-compose` required.
> ⚠️ Use `podman-compose` (Python package), NOT `podman compose` (delegates to docker-compose, broken socket). If containers fail with no clear error, check you're running the right command.
> ⚠️ podman-compose 1.5.0 may print `Build command failed` after a HEALTHCHECK OCI-format warning. Non-fatal — verify image tagged (`podman images`) before treating as failure.
> ⚠️ **Stale image:** `podman-compose up -d --build backend` may build a new image but NOT recreate the container — the running container keeps the old image. Fix: `podman rm -f <container>` then `podman-compose up -d <service>`. Verify the container's image: `podman inspect <container> --format '{{.Image}}'`.
> ⚠️ **Frontend build chain (fixed 2026-09-21, keep these invariants):** frontend image builds with pnpm, not npm. Four things must stay true or build fails:
>
> 1. `frontend/package.json` pins `"packageManager": "pnpm@11.22.0"` — bare `corepack enable` fetches latest pnpm (12.x), which hard-fails install with `ERR_PNPM_IGNORED_BUILDS`.
> 2. pnpm 11 requires Node ≥22.13 (`node:sqlite` builtin) — Dockerfile base MUST be `node:22-slim`, not node:20.
> 3. Dockerfile `COPY` must include `pnpm-workspace.yaml` (holds `allowBuilds: esbuild: true`); omitting it → `ERR_PNPM_IGNORED_BUILDS` again.
> 4. `frontend/.dockerignore` must exclude `node_modules`, `dist`, `*.tsbuildinfo`, `.env` — compose build context is `./frontend`, root `.dockerignore` does not apply; host `node_modules` copied in makes `pnpm build` abort (`ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`).
>    ⚠️ **Frontend CMD:** `pnpm preview -- --host ...` is broken — pnpm passes `--` through to the script, vite treats it as end-of-options and binds localhost:4173 (container port 5173 dead, curl 000). Correct CMD: `pnpm exec vite preview --host 0.0.0.0 --port 5173`.

### Quick start

```bash
podman-compose up --build
```

Builds images from `backend/Dockerfile` and `frontend/Dockerfile`, starts both containers.

### Build images only

```bash
podman-compose build
```

### Run in background

```bash
podman-compose up --build -d
```

Frontend quirk: podman-compose may leave `open-tavern_frontend_1` in `Created` state (gated on backend health) even after backend healthy. Workaround:

```bash
podman start open-tavern_frontend_1
```

### Stop containers

```bash
podman-compose down
```

### View logs

```bash
podman-compose logs -f backend   # follow backend logs
podman-compose logs -f frontend  # follow frontend logs
podman-compose logs              # all services
```

### Persistent data (SQLite)

SQLite DB lives in the `backend-data` volume (`docker-compose.yml` line 13). Data survives container restarts and rebuilds.

- Volume: `backend-data` → mounted at `/data` inside backend container
- DB path inside container: `/data/open_tavern.db`
- `OPEN_TAVERN_DB` env var set to `/data/open_tavern.db` (line 10)

**SELinux (Enforcing host):** volume mount MUST be `backend-data:/data:Z`. Without `:Z`, `container_t` denied write → sqlite readonly error.

**Volume ownership:** container runs `appuser` uid 10001. If DB file owned by other uid → `sqlite3.OperationalError: attempt to write a readonly database`. Fix:

```bash
podman unshare chown -R 10001:10001 /home/omera/.local/share/containers/storage/volumes/open-tavern_backend-data/_data
```

To inspect the DB from the host:

```bash
podman volume inspect open-tavern_backend-data
# copy DB out if needed:
podman cp $(podman-compose ps -q backend):/data/open_tavern.db ./open_tavern.db
```

### Production runtime

- `docker compose up --build` (or `podman-compose up --build`) builds and starts both containers.
- Backend container binds `0.0.0.0` internally (compose sets `OPEN_TAVERN_BIND_HOST=0.0.0.0` so the frontend container reaches it over the docker network); the host port must bind loopback (`127.0.0.1:8000:8000` in `docker-compose.yml`) so the API is never exposed off-host. The frontend container proxies `/sessions` + `/world` + `/images` to the backend over the docker network. ⚠️ `docker-compose.yml` currently maps `OPEN_TAVERN_BIND_IP` (default Tailscale IP) — change it to `127.0.0.1` to match this topology.
- **No auth.** The frontend sends no `Authorization` header. The Settings tab (⚙) holds Appearance (theme: dark/light/system), Text generation (Server/OpenAI/OpenRouter/Legacy) and Image generation (Off/OpenAI/OpenRouter, manual prompt only, may incur provider cost, uncached). The text `X-API-Key` field is an OpenAI-key override for LLM calls, not auth. Tailnet is the trust boundary — tailnet devices reach the frontend only. The Base URL field is BYO-key/local only: a request carrying `X-Base-Url` without its own `X-API-Key` is rejected with 400 (unless the URL is local/loopback), so the server's `OPENAI_API_KEY` is never sent to a caller-chosen host. Named providers (OpenAI/OpenRouter) never accept a URL. Preset keys are stored plaintext in browser `localStorage` (`open-tavern-settings`); the server env key lives in the backend environment and is never sent to the browser. Migrated legacy clients can still use their existing URL.
- Runs as non-root user `appuser` (uid 10001); SQLite volume `backend-data` mounted at `/data` with `:Z` (SELinux).
- `restart: unless-stopped` on both services.
- Frontend `depends_on: backend: condition: service_healthy` — waits for backend health before starting.
- Backend `HEALTHCHECK` hits `GET /sessions` every 30s.

### Files referenced

| File                           | Purpose                                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `backend/Dockerfile`           | Python 3.13-slim, installs deps, runs uvicorn on `0.0.0.0:8000`                                                          |
| `frontend/Dockerfile`          | Node 22-slim, pnpm 11.22.0 (corepack via `packageManager` pin), builds dist, serves via `vite preview` on `0.0.0.0:5173` |
| `frontend/.dockerignore`       | Excludes `node_modules`, `dist`, `*.tsbuildinfo`, `.env` from frontend build context                                     |
| `frontend/pnpm-workspace.yaml` | `allowBuilds: esbuild: true` — required inside image (Dockerfile COPY) or pnpm install fails                             |
| `docker-compose.yml`           | Defines `backend` + `frontend` services, `backend-data` volume, port mappings                                            |
| `.dockerignore`                | Excludes `.git`, `node_modules`, `.env`, `*.md`, Dockerfiles from build context                                          |

## k3s Deployment (prod — `slave` cluster)

Prod stack runs on the single-node k3s cluster (`slave`) in the `home` namespace,
exposed at `https://slave.tail7c13f3.ts.net/tavern` via traefik. Manifests +
full details: `deploy/k3s/README.md`. Images use `imagePullPolicy: Never` — they
must exist in k3s containerd before apply.

### First-time deploy

```sh
podman build -t localhost/open-tavern_backend:latest ./backend
podman build --build-arg VITE_BASE=/tavern/ -t localhost/open-tavern_frontend:tavern ./frontend
podman save localhost/open-tavern_backend:latest | ssh slave 'sudo k3s ctr images import -'
podman save localhost/open-tavern_frontend:tavern | ssh slave 'sudo k3s ctr images import -'
kubectl apply -f deploy/k3s/backend.yaml   # PVC first, backend waits for it
kubectl apply -f deploy/k3s/frontend.yaml
kubectl apply -f deploy/k3s/ingress.yaml
kubectl -n home rollout status deploy/open-tavern-backend
kubectl -n home rollout status deploy/open-tavern-frontend
```

Optional OpenAI key: `kubectl -n home create secret generic open-tavern-openai --from-literal=OPENAI_API_KEY=sk-...`

### Update an image (verified 2026-09-23)

```sh
podman build -t localhost/open-tavern_backend:latest ./backend
podman build --build-arg VITE_BASE=/tavern/ -t localhost/open-tavern_frontend:tavern ./frontend
podman save localhost/open-tavern_backend:latest | ssh slave 'sudo k3s ctr images import -'
podman save localhost/open-tavern_frontend:tavern | ssh slave 'sudo k3s ctr images import -'
ssh slave 'sudo k3s kubectl -n home rollout restart deploy/open-tavern-backend deploy/open-tavern-frontend'
ssh slave 'sudo k3s kubectl -n home rollout status deploy/open-tavern-backend --timeout=180s'
ssh slave 'sudo k3s kubectl -n home rollout status deploy/open-tavern-frontend --timeout=180s'
```

`imagePullPolicy: Never` → rollout restart alone picks up the newly imported image, no registry needed.

### k3s health check

```sh
curl -s -o /dev/null -w "%{http_code}\n" https://slave.tail7c13f3.ts.net/tavern/          # expect 200
curl -s -o /dev/null -w "%{http_code}\n" https://slave.tail7c13f3.ts.net/tavern/sessions  # expect 200
```

- SQLite lives on the `open-tavern-data` PVC (local-path, 1Gi) at `/data/open_tavern.db`. Single replica only.
- Frontend proxy target: `OPEN_TAVERN_PROXY_TARGET=http://backend:8000` (in-cluster service).
- Frontend build MUST bake the subpath: `VITE_BASE=/tavern/`.

## Remote Access (LAN / Tailscale)

Frontend is same-origin: `frontend/src/api.ts` uses an empty base URL, so requests
go to the page origin and the Vite server proxies `/sessions` + `/world` + `/images` (and
`/tavern/sessions` + `/tavern/world` + `/tavern/images`, prefix stripped) to
`http://127.0.0.1:8000`. No `VITE_API_BASE_URL` override needed.

Required for remote access:

1. Backend MUST stay on loopback (`127.0.0.1`, the default) — it is reached only through the Vite proxy, never directly.
2. Frontend MUST bind `0.0.0.0` (`--host 0.0.0.0`).
3. Firewall open on port 5173 only (8000 stays loopback).
4. No CORS config needed — the browser only talks to the frontend origin.

Symptom: `failed to fetch` in browser on character create or any API call.
Cause: backend unreachable at `127.0.0.1:8000` (not running, wrong port) OR Vite proxy missing/misconfigured.
Verify from remote device: `curl http://<host-ip>:5173/sessions` → expect `200` (proxied).

## PWA (installable app)

Frontend ships a service worker + web app manifest, so the app can be installed and run standalone.

**Requirement — secure context.** Service workers need HTTPS (or `localhost`). Remote/tailnet access must use Tailscale HTTPS (`https://<machine>.<tailnet>.ts.net`); plain `http://<host-ip>:5173` is not a secure context and the PWA will not register.

**Install**

- **Desktop (Chrome/Edge):** an install button appears in the app header when the browser fires `beforeinstallprompt`. Click it → confirm the browser prompt.
- **iOS Safari:** no install button. Tap **Share → Add to Home Screen**.

**Offline behavior**

- `GET /sessions` and `GET /world` are cached NetworkFirst with a 5-minute (300s) TTL — served from cache when offline, refreshed in the background when online. `POST /images/generate` is not cached (`Cache-Control: no-store`).
- Writes (`POST`/`PUT`/`DELETE`) are not cached and not retried — they require connectivity and fail fast. No Background Sync.

**Update prompt**

- Service worker uses `registerType: 'prompt'`. When a new build is deployed a toast appears; **Refresh** reloads the app via `updateServiceWorker(true)`.
- The `offlineReady` toast ('App ready to work offline') appears on the first visit where the service worker becomes ready, not only on updates.

**Dev mode**

- PWA is enabled in dev too (`devOptions.enabled: true`), so the service worker and install prompt are testable against the Vite dev server.

## Health Check

```bash
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8000/sessions   # expect 200
curl -s -o /dev/null -w "%{http_code}\n" http://<host-ip>:5173/           # expect 302 (redirects to /tavern/)
curl -s -o /dev/null -w "%{http_code}\n" http://<host-ip>:5173/tavern/    # expect 200 (app HTML)
curl -s -o /dev/null -w "%{http_code}\n" http://<host-ip>:5173/sessions   # expect 200 (proxied)
curl -s -o /dev/null -w "%{http_code}\n" http://<host-ip>:5173/tavern/sessions   # expect 200 (proxied, prefix stripped)
```

`<host-ip>` = LAN IP of machine (e.g. `192.168.1.213`). `localhost` works for local access.

No token auth — `GET /sessions` is open. Backend `Dockerfile` HEALTHCHECK and compose `depends_on: service_healthy` both use it.

## Verify End-to-End

1. `POST /sessions` with `{"world_theme": "fantasy"}` → 201, `session_id`.
2. `POST /sessions/{id}/character` — requires LLM call → needs `OPENAI_API_KEY`.
3. `POST /sessions/{id}/action` — game loop → needs `OPENAI_API_KEY`.
4. `GET /sessions` → list includes new session.

## Tests

```bash
cd backend
.venv/bin/python -m pytest -q    # 235 passed (2026-08-28)
```

## Migrations

Schema migrations live in `backend/src/open_tavern/storage/db.py` as an ordered list (`_MIGRATIONS`), each entry `(version, step)`.

- Forward-only: older DBs migrate step-by-step on open; newer DBs refused with `SchemaTooNewError` (stored `schema_version` > latest known).
- Non-destructive: steps are `CREATE TABLE IF NOT EXISTS` + idempotent `ALTER TABLE ADD COLUMN` only — no `DROP`, no data loss.
- Version tracked in `meta` table (`schema_version` key); legacy unversioned DBs get a fresh write and migrate forward.

History (2026-08-28):

- `sessions` schema migrated: `title`, `updated_at`, `state_json` added via idempotent `ALTER TABLE` in `storage/db.py`.
- Legacy rows (pre-migration) backfilled: `title = world_theme`, `updated_at = created_at`.
- Hardening added in `storage/db.py`: `list_sessions`/`session_summary` coalesce `title`/`updated_at` fallback to `world_theme`/`created_at` — prevents NULL crash on any future legacy rows.

## Firewall (remote access)

Machine runs firewalld (default public zone allows only ssh/cockpit). Remote access to 5173 blocked until port opened (8000 stays loopback, no rule needed):

```bash
sudo firewall-cmd --permanent --add-port=5173/tcp
sudo firewall-cmd --reload
```

Verify: `sudo firewall-cmd --list-ports` → `5173/tcp`.

Remote over internet (not LAN) also needs router port-forwarding to this machine's LAN IP.

## Manual Steps Remaining

1. **Set `OPENAI_API_KEY`** (and optionally `OPENAI_BASE_URL`/`OPENAI_MODEL`) in the
   backend process env. Optional — app boots without it; AI features (character
   generation, GM narration) return 503 until set. Export before starting uvicorn — app
   reads process env only (no `.env` loader).
2. No seed data required — empty DB works. 2 dev sessions present in `open_tavern.db`
   (1 `up-verify` session added during 2026-09-01 `/up` verification POST /sessions; older
   dev sessions cleaned since last refresh).
3. `frontend/.env` currently empty (no keys) — fine, frontend derives backend URL from
   browser host. `.env.example` now documents the optional `VITE_API_BASE_URL` override.
4. **Frontend auth removed (2026-09-21)** — bearer-token machinery deleted from the frontend (`getToken`/`setToken`/`adoptTokenFromQuery` gone; no `Authorization` header). Backend binds loopback and Vite proxies `/sessions` + `/world`; tailnet is the trust boundary. No token to paste.
5. **Local mode verified 2026-09-21** — uvicorn `127.0.0.1:8000` + vite `0.0.0.0:5173`; `GET /sessions` → 200, `GET /` → 200. Ports were free; no containers running.
6. **Local mode re-verified 2026-10-10** — stack already running from this repo (uvicorn started 2026-10-10, vite since 2026-09-25). `GET /sessions` → 200; `GET /` → 302 → `GET /tavern/` → 200; proxied `/sessions` + `/tavern/sessions` → 200. ⚠️ Backend process env carried `OPENROUTER_API_KEY` but no `OPENAI_API_KEY` — the app reads only `OPENAI_API_KEY`, so AI endpoints 503 until it is exported (`OPENAI_BASE_URL` already points at OpenRouter).
