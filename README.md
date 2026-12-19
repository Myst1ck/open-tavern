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
| `OPEN_TAVERN_DB`  | `open_tavern.db`          | SQLite file path (optional)       |
| `OPEN_TAVERN_BIND_HOST` | `127.0.0.1`        | uvicorn bind host                 |
| `OPEN_TAVERN_TRUST_PROXY` | *(unset)*         | `=1` trusts `X-Forwarded-For` for rate-limit client keys |

All LLM configuration is per-browser in the Settings tab (Local, OpenAI,
OpenRouter) — the API routes never read `OPENAI_*` environment variables.
Named text providers require an API key and accept an optional model ID; named
image providers require both a model ID and an API key. Local providers
(OpenAI-compatible) require a base URL and a model ID; the API key is optional.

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

### Accounts

Choose **Create an account** on the sign-in screen. Usernames are 3–32 ASCII
letters, digits, underscores or hyphens; passwords must be at least 8 characters.
There is no password reset or recovery, so keep the password safe. Sign out from
the account control in the header.

The bearer token is kept in this tab's `sessionStorage` (or memory if storage
is unavailable), not in a cookie or `localStorage`. Closing the tab normally
ends that browser session, though browser session restore may retain it. A tab opened with an opener may initially receive a copy of
the opener's session storage; sign out or use a separate browser profile when
sharing a device. Server tokens expire after 30 days and sign-out attempts to
revoke the current token.

Tales and non-secret settings sync to the account. API keys entered in this
browser remain in plaintext in `localStorage`, scoped to the account; they are
sent to the backend with generation requests for forwarding to the configured
provider, but the old `/settings` endpoint never stores them. Browser scripts on
the same origin can read them. Sign-out does not delete them from the browser.
Keys can instead be saved to the account for cross-device use (below); existing
browser-local keys are never uploaded automatically.

Existing anonymous database rows remain preserved but are not assigned to an
account and are inaccessible through the account UI/API. Old anonymous browser
settings are likewise left untouched and are not imported. Back up the database
before upgrading; there is no automatic migration of anonymous tales.

### API key sync

Text and image API keys can be saved to the account so generation works from a
clean browser after sign-in. Two endpoints back this:

- `GET /settings/credentials` — reports `available` plus per-slot `saved`
  flags. It never returns key material.
- `PUT /settings/credentials` — saves the non-secret settings plus an explicit
  `keep` / `set` / `remove` action per slot. `keep` with a blank key reuses the
  stored key; changing provider or destination invalidates the binding and
  requires a new key. A failed save changes neither settings nor credentials.

Keys are stored as ciphertext only, encrypted with a Fernet key from the
`OPEN_TAVERN_CREDENTIALS_KEY` environment variable and bound to the account,
provider, and normalized destination. The variable is a deployment secret: keep
it out of the database and backups; losing it means re-entering keys (stored
ciphertext is never overwritten or deleted as a fallback). Without it the
server reports `available: false` and `set` fails with 503 — browser-only mode.
The legacy `PUT /settings` still rejects `apiKey` fields, so old clients cannot
sync secrets. Synced keys require HTTPS on the browser-to-app and
app-to-provider links; `local` providers are only accepted over `https://`.
Removing a saved key clears the server copy but does not revoke the key at the
provider — rotate it there if it leaked.

## Production (Docker)

```bash
docker compose up --build
```

- Backend container binds `0.0.0.0` internally; host port binds the machine's Tailscale IP (`docker-compose.yml`) — reachable over Tailscale, not LAN. Substitute your own Tailscale IP (`tailscale ip -4`).
- Non-root user, `restart: unless-stopped`, SQLite in `backend-data` volume.
- Frontend waits on backend health (`depends_on: service_healthy`); backend `HEALTHCHECK` = `GET /health` (auth-exempt).
- No API key is required to start — the app boots without any provider configured; AI calls return 503 until a provider is chosen in Settings.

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
- **Text generation** — provider: `Local (OpenAI-compatible)` (your own
  endpoint, e.g. a local Ollama server — base URL must point at a loopback,
  LAN, or Tailscale host; API key optional), `OpenAI` (fixed
  `https://api.openai.com/v1`), or `OpenRouter` (fixed
  `https://openrouter.ai/api/v1`, provider-prefixed model IDs like
  `openai/gpt-4o-mini`). Local text requires a base URL and a model ID (API
  key optional); named providers require an API key and may omit the model ID
  (the provider default is used).
- **Image generation** — provider: `Off` (default), `Local (OpenAI-compatible)`
  (your own image endpoint — base URL required, API key optional), `OpenAI`, or
  `OpenRouter`. Off makes no requests. Local image requires a base URL and a
  model ID (API key optional); named image providers require both an API key
  and a model ID (e.g. `gpt-image-1.5`, `bytedance-seed/seedream-4.5`). Image
  generation is **manual prompt only**: type a prompt in the scene-illustration
  panel and click Generate — there is no auto-send to the transcript. Each
  generation may incur provider cost (billed per image at the provider's rates).
  Images are **not cached** by the browser or the server (`Cache-Control:
  no-store`); every Generate re-requests the provider.
- **Key storage** — provider keys are stored in the browser's `localStorage`
  (`open-tavern-account-keys:<account-id>`, plaintext, per-origin). The backend
  receives keys for generation requests but does not store them. Local providers send `X-Base-Url` (loopback, LAN, or
  Tailscale host) along with the key; named providers never accept a URL.

## Install as an app (PWA)

The frontend is installable and runs standalone from the home screen. The service
worker caches app assets, not authenticated API responses.

- **Desktop (Chrome/Edge):** click the install button in the app header (shown when the browser fires `beforeinstallprompt`).
- **iOS Safari:** **Share → Add to Home Screen** (no install button).
- **Offline:** account restoration, tales, and generation require connectivity; there is no background sync. Images and account API responses are not cached.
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
