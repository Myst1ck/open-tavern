# Open Tavern

Open-source, AI-powered text RPG in the spirit of Old Greg's Tavern. You bring
your own OpenAI-compatible API key; an AI game master narrates a D&D 5e-style
adventure while a deterministic engine owns all the dice.

**Dice-ownership model:** the AI never rolls dice. It narrates and, when an
outcome is uncertain, emits a `[CHECK:...]` tag. The engine resolves the roll,
feeds the result back, and the AI narrates the outcome.

## Architecture

| Layer    | Tech                              | Responsibility                                     |
|----------|-----------------------------------|----------------------------------------------------|
| Backend  | Python + FastAPI                  | Session/character/action endpoints, game loop      |
| Engine   | Pure Python modules               | Dice math, character sheet, state, tag protocol    |
| AI       | OpenAI-compatible chat client     | Narration + structured tags (BYO key)              |
| Storage  | SQLite (stdlib `sqlite3`)         | Sessions, characters, messages                     |
| Frontend | React + Vite (TypeScript)         | Thin chat UI, character creation, sheet display    |

```
backend/src/open_tavern/
├── api/        FastAPI routes + schemas
├── dice/       d20, advantage/disadvantage, XdY expressions, skill checks
├── character/  D&D 5e sheet: validation, normalization, derived values
├── state/      immutable GameState + pure reducers
├── protocol/   parses GM tags into typed actions
├── story/      LLM client, GM prompts, two-phase turn loop, char gen
└── storage/    SQLite persistence
```

## Setup

### Prerequisites

- Python 3.13+
- [uv](https://docs.astral.sh/uv/)
- Node 20+ (Node 22.18+ required for frontend tests, which run via `node --test`)

### Backend

```bash
cd backend
uv sync --extra dev
```

Set environment variables:

| Variable        | Default                     | Description                       |
|-----------------|-----------------------------|-----------------------------------|
| `OPENAI_API_KEY`  | *(optional)*              | Server-default text-generation key. Optional — AI calls fail with 503 until set |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | Server-default provider base URL. Env-only — `X-Base-Url` header not honored for named providers; honored only with a user key or a local/loopback URL (legacy clients) |
| `OPENAI_MODEL`    | `gpt-4o-mini`             | Server-default model to call      |
| `OPEN_TAVERN_DB`  | `open_tavern.db`          | SQLite file path (optional)       |
| `OPEN_TAVERN_BIND_HOST` | `127.0.0.1`        | uvicorn bind host                 |
| `OPEN_TAVERN_TRUST_PROXY` | *(unset)*         | `=1` trusts `X-Forwarded-For` for rate-limit client keys |

The server env above is the **Server (env)** text provider. Named providers
(OpenAI, OpenRouter) and image generation are configured per-browser in the
Settings tab — see below. Named text providers require an API key and accept an
optional model ID; named image providers require both a model ID and an API key.

Run the backend:

```bash
uv run uvicorn open_tavern.api.main:app --reload
```

Serves on `http://localhost:8000`.

### Frontend

```bash
cd frontend
npm install
cp .env.example .env   # VITE_API_BASE_URL defaults to http://localhost:8000
npm run dev
```

Open the printed URL (default `http://localhost:5173`).

## Production (Docker)

```bash
docker compose up --build
```

- Backend container binds `0.0.0.0` internally; host port binds the machine's Tailscale IP (`docker-compose.yml`) — reachable over Tailscale, not LAN. Substitute your own Tailscale IP (`tailscale ip -4`).
- Non-root user, `restart: unless-stopped`, SQLite in `backend-data` volume.
- Frontend waits on backend health (`depends_on: service_healthy`); backend `HEALTHCHECK` = `GET /sessions` (auth-exempt).
- `OPENAI_API_KEY` optional — app starts without it; AI calls return 503 until set.

## Manual play flow

The flow is: **home → world generation ("Forge your world") → character → play**.

1. The **home screen** shows the saved tales list and a **Create new tale**
   card. Settings live in the **Settings** tab (⚙), not on the home screen. No
   world generation happens here and no session exists yet.
2. Click **Create new tale** to open the dedicated world-generation step,
   titled **Forge your world**. Describe your world in the textarea and click
   **Generate World** (or **Surprise me** for a random world). The AI returns a
   theme + premise shown in a preview card.
3. **Generate Again** to reroll the world, or **Accept** to start. Accepting
   creates the session and moves to character creation.
4. Describe your character in free text (race, concept, backstory). The AI
   generates a full D&D 5e sheet as JSON; the engine validates it and computes
   every derived value (modifiers, proficiency bonus, HP) itself.
5. Type actions. The GM narrates. When an outcome is uncertain the GM emits a
   `[CHECK:...]` tag — the engine rolls automatically and the GM narrates the
   result. Repeat.

Going back from character creation to world generation abandons the pending
session and resets character progress — accepting a world always starts fresh.
Leaving the **Forge your world** step discards the generated world; nothing is
persisted until you accept.

## Settings tab

The **Settings** tab (⚙) holds three sections: **Appearance**, **Text
generation**, **Image generation**.

- **Appearance** — theme: `dark`, `light`, or `system` (follows the OS
  preference). Applied to the document root and the `theme-color` meta tag.
- **Text generation** — provider: `Server (env)` (uses `OPENAI_BASE_URL` +
  `OPENAI_API_KEY` from the environment; no browser key needed), `OpenAI`
  (fixed `https://api.openai.com/v1`), `OpenRouter` (fixed
  `https://openrouter.ai/api/v1`, provider-prefixed model IDs like
  `openai/gpt-4o-mini`), or `Legacy` (custom OpenAI-compatible endpoint, e.g. a
  local Ollama server — migrated settings only, not selectable in the dropdown).
  Named providers require an API key; named text providers may omit the model
  ID (the provider default is used). Legacy/local text requires nothing.
- **Image generation** — provider: `Off` (default), `OpenAI`, or `OpenRouter`.
  Off makes no requests. Named image providers require both an API key and a
  model ID (e.g. `gpt-image-1.5`, `bytedance-seed/seedream-4.5`). Image
  generation is **manual prompt only**: type a prompt in the scene-illustration
  panel and click Generate — there is no auto-send to the transcript. Each
  generation may incur provider cost (billed per image at the provider's rates).
  Images are **not cached** by the browser or the server (`Cache-Control:
  no-store`); every Generate re-requests the provider.
- **Key storage** — preset/provider keys are stored in the browser's
  `localStorage` (`open-tavern-settings`, plaintext, per-origin). The server
  env key lives in the backend environment and is never sent to the browser.
  Legacy clients that already carry an `X-Base-Url` header keep working: the
  URL is honored only when the request also carries its own `X-API-Key` or the
  URL is local/loopback; named providers never accept a URL.

## Install as an app (PWA)

The frontend is installable — a service worker caches read endpoints and the app runs standalone from the home screen.

- **Desktop (Chrome/Edge):** click the install button in the app header (shown when the browser fires `beforeinstallprompt`).
- **iOS Safari:** **Share → Add to Home Screen** (no install button).
- **Offline:** `GET /sessions` and `GET /world` are cached NetworkFirst for 5 minutes, so recent data is readable offline. `POST /images/generate` is not cached (no-store). Writes need connectivity and fail fast — no background sync.
- **Updates:** when a new version ships, a toast appears; **Refresh** reloads into the new build. An 'App ready to work offline' toast also appears on the first visit where the service worker becomes ready.
- **Requirement:** service workers need a secure context — use Tailscale HTTPS (`https://<machine>.<tailnet>.ts.net`) or `localhost`.

## Tag protocol

The GM embeds these tags in narration; the engine parses them, strips them from
the prose, and applies their effects. The AI never rolls dice.

| Tag | Effect |
|-----|--------|
| `[CHECK:<ability or skill> DC<n>]` | Request a d20 roll vs a difficulty class |
| `[DAMAGE:<XdY+Z>]` | Engine rolls the dice and subtracts the total from HP |
| `[ITEM:+name]` / `[ITEM:-name]` | Add / remove an inventory item |
| `[HP:+n]` / `[HP:-n]` | Change hit points directly |
| `[CONDITION:+name]` / `[CONDITION:-name]` | Apply / clear a condition |

Example: `You swing your sword. [CHECK:strength DC15] [DAMAGE:2d6]`

## Testing

```bash
cd backend
uv run pytest tests/ -q
```

## MVP limitations

- Running game state is held in an in-memory cache and resets on server
  restart; only characters and messages persist to SQLite.
- Narration is non-streaming (full response returned at once).
- OpenAI-compatible providers only; no streaming, no multi-turn memory beyond
  the persisted message history.
- Image generation is manual-prompt only and uncached; it may incur provider
  cost per generation.
