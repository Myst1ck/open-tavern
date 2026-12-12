import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, describe, it } from "node:test";
import { URL } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { createServer } from "vite";

// ── Browser-surface stubs ─────────────────────────────────────────────
// SSR renders call window.matchMedia (RollCard motion preference) and
// window.localStorage (Chat action mode, character draft) at render time.
const motion = { reduced: false };
const store = new Map();
globalThis.window = {
  matchMedia: () => ({
    matches: motion.reduced,
    addEventListener() {},
    removeEventListener() {},
  }),
  localStorage: {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  },
  setTimeout: (...args) => globalThis.setTimeout(...args),
  clearTimeout: (...args) => globalThis.clearTimeout(...args),
};
globalThis.localStorage = globalThis.window.localStorage;

const server = await createServer({
  configFile: false,
  logLevel: "silent",
  server: { middlewareMode: true },
  appType: "custom",
  plugins: [react()],
});
after(() => server.close());

const { default: CharacterSheetView } = await server.ssrLoadModule(
  "/src/components/CharacterSheet.tsx",
);
const { default: RollCard } = await server.ssrLoadModule(
  "/src/components/RollCard.tsx",
);
const { default: Chat, MessageBubble } = await server.ssrLoadModule(
  "/src/components/Chat.tsx",
);
const { default: InventoryGrid } = await server.ssrLoadModule(
  "/src/components/InventoryGrid.tsx",
);
const { default: WorldGenView } = await server.ssrLoadModule(
  "/src/components/WorldGenView.tsx",
);
const { default: CharacterCreationView } = await server.ssrLoadModule(
  "/src/components/CharacterCreationView.tsx",
);

// ── Fixtures ──────────────────────────────────────────────────────────

function character(overrides = {}) {
  return {
    name: "Briar",
    race: "Half-orc",
    character_class: "Ranger",
    level: 3,
    abilities: {
      strength: 16,
      dexterity: 14,
      constitution: 13,
      intelligence: 10,
      wisdom: 12,
      charisma: 8,
    },
    skills: { Perception: true, Stealth: true, Athletics: false, Arcana: false },
    hp: 24,
    max_hp: 30,
    proficiency_bonus: 2,
    inventory: [],
    conditions: [],
    backstory: "",
    goals: [
      {
        title: "Find the wyrm",
        description: "Track it to the ash fields",
        status: "active",
      },
    ],
    quests: [
      { title: "Cleanse the spring", description: "", status: "complete" },
    ],
    ...overrides,
  };
}

function roll(overrides = {}) {
  return {
    name: "Dexterity saving throw",
    dc: 15,
    modifier: 2,
    d20: 14,
    total: 16,
    success: true,
    crit_success: false,
    crit_fail: false,
    ...overrides,
  };
}

const item = {
  id: "i1",
  name: "Longsword",
  type: "weapon",
  tags: [],
  stats: { damage: 10, armor: 0, value: 15, weight: 3, extra: {} },
  description: "A blade.",
  equipped: true,
  quantity: 1,
};

// ── CharacterSheet: recognizable D&D stat block ───────────────────────

describe("CharacterSheet stat block", () => {
  it("renders the header, all six abilities with scores and modifiers", () => {
    const html = renderToString(
      createElement(CharacterSheetView, { character: character() }),
    );
    assert.match(html, /sheet-header/);
    assert.match(html, /Briar/);
    assert.match(html, /Half-orc/);
    assert.match(html, /Ranger/);
    assert.match(html, /Level[^0-9]*3/);

    for (const short of ["STR", "DEX", "CON", "INT", "WIS", "CHA"]) {
      assert.match(html, new RegExp(`ability-short[^>]*>${short}<`), short);
    }
    // Scores 16/14/13/10/12/8 and 5e modifiers +3/+2/+1/+0/+1/-1.
    for (const score of ["16", "14", "13", "10", "12", "8"]) {
      assert.match(html, new RegExp(`ability-score[^>]*>${score}<`), score);
    }
    for (const mod of ["+3", "+2", "+1", "+0", "-1"]) {
      assert.match(html, new RegExp(`ability-mod[^>]*>${mod.replace("+", "\\+")}<`), mod);
    }
  });

  it("keeps HP, proficiency, skills and goal/quest status semantics", () => {
    const html = renderToString(
      createElement(CharacterSheetView, { character: character() }),
    );
    assert.match(html, /HP[^0-9]*24[^0-9]*\/[^0-9]*30/);
    assert.match(html, /Proficiency[^0-9]*\+[^0-9]*2/);
    assert.equal((html.match(/skill-tag trained/g) ?? []).length, 2);
    assert.equal((html.match(/class="skill-tag"/g) ?? []).length, 2);
    // Perception: WIS +1 + prof +2 = +3; Stealth: DEX +2 + prof +2 = +4.
    assert.match(html, /skill-mod[^>]*>\+3</);
    assert.match(html, /skill-mod[^>]*>\+4</);
    assert.match(html, /Find the wyrm/);
    assert.match(html, /Track it to the ash fields/);
    assert.match(html, /status-tag active/);
    assert.match(html, /Cleanse the spring/);
    assert.match(html, /status-tag complete/);
  });

  it("preserves empty and fallback states", () => {
    const bare = renderToString(
      createElement(CharacterSheetView, {
        character: character({
          goals: undefined,
          quests: undefined,
          backstory: "Once, a scout walked alone.",
        }),
      }),
    );
    // Conditions, goals and quests all read "None" when empty.
    assert.equal((bare.match(/>None</g) ?? []).length, 3);
    assert.doesNotMatch(bare, /sheet-persona-block/);
    assert.match(bare, /sheet-backstory/);
    assert.match(bare, /Once, a scout walked alone\./);
  });
});

// ── RollCard: dice semantics, reveal states, motion preference ────────

describe("RollCard dice semantics", () => {
  it("pending cards are pressable and hide the outcome", () => {
    motion.reduced = false;
    const html = renderToString(createElement(RollCard, { roll: roll() }));
    assert.match(html, /roll-card--pending/);
    assert.match(html, /<button/);
    assert.doesNotMatch(html, /roll-card-badge/);
    assert.doesNotMatch(html, /Success|Failure/);
    // While tumbling the die hides its value; the revealed label carries it.
    assert.match(html, /Rolling a twenty-sided die/);
    assert.match(html, /DC[^0-9]*15/);
  });

  it("revealed cards show the full breakdown and outcome badge", () => {
    const html = renderToString(
      createElement(RollCard, { roll: roll(), initialRevealed: true }),
    );
    assert.match(html, /roll-card--revealed/);
    assert.match(html, /roll-card-badge--success/);
    assert.match(html, /roll-card-breakdown/);
    for (const label of ["d20", "Modifier", "Total", "Outcome"]) {
      assert.match(html, new RegExp(`>${label}<`), label);
    }
    assert.match(html, /Twenty-sided die showing 14/);
    assert.match(html, />16</);
  });

  it("critical results carry the critical badge", () => {
    const html = renderToString(
      createElement(RollCard, {
        roll: roll({ crit_success: true, d20: 20, total: 22 }),
        initialRevealed: true,
      }),
    );
    assert.match(html, /roll-card-badge--crit/);
    assert.match(html, /Critical success/);
  });

  it("reduced motion reveals instantly without the pending button", () => {
    motion.reduced = true;
    const html = renderToString(createElement(RollCard, { roll: roll() }));
    assert.match(html, /roll-card--revealed/);
    assert.doesNotMatch(html, /roll-card--pending/);
    motion.reduced = false;
  });
});

// ── Chat: DM narration vs player voices, composer, empty/error ────────

describe("Chat campaign transcript", () => {
  it("marks narration and player turns as distinct voices", () => {
    const gm = renderToString(
      createElement(MessageBubble, {
        entry: {
          kind: "message",
          id: "m1",
          role: "assistant",
          content: "The doors **groan** open.",
        },
      }),
    );
    assert.match(gm, /chat-message gm/);
    assert.match(gm, />The Tavern</);
    assert.match(gm, /<strong>groan<\/strong>/);

    const say = renderToString(
      createElement(MessageBubble, {
        entry: {
          kind: "message",
          id: "m2",
          role: "user",
          content: "I parry.",
          actionKind: "say",
        },
      }),
    );
    assert.match(say, /chat-message player say/);
    assert.match(say, />You</);

    const cont = renderToString(
      createElement(MessageBubble, {
        entry: {
          kind: "message",
          id: "m3",
          role: "user",
          content: "",
          actionKind: "continue",
        },
      }),
    );
    assert.match(cont, /placeholder/);
    assert.match(cont, /scene continues/);
  });

  it("keeps the composer, empty state and error wiring intact", () => {
    store.clear();
    const idle = renderToString(
      createElement(Chat, { entries: [], busy: false, error: null, onSend: () => {} }),
    );
    assert.match(idle, /chat-panel/);
    assert.match(idle, /The tavern is quiet/);
    assert.match(idle, /mode-toggle/);
    assert.match(idle, />\s*Act/);
    assert.match(idle, /aria-label="Action input"/);
    assert.match(idle, /send-button/);
    assert.match(idle, /disabled=""/);

    const busy = renderToString(
      createElement(Chat, {
        entries: [],
        busy: true,
        error: "The stream broke",
        onSend: () => {},
      }),
    );
    assert.match(busy, /chat-error/);
    assert.match(busy, /The stream broke/);
  });
});

// ── Inventory, WorldGenView, CharacterCreationView ────────────────────

describe("Setup and inventory surfaces", () => {
  it("inventory cards stay tappable with equipped state and empty copy", () => {
    const empty = renderToString(
      createElement(InventoryGrid, {
        items: [],
        onItemClick: () => {},
        onItemHover: () => {},
      }),
    );
    assert.match(empty, /Inventory empty/);

    const html = renderToString(
      createElement(InventoryGrid, {
        items: [item],
        onItemClick: () => {},
        onItemHover: () => {},
      }),
    );
    assert.match(html, /inventory-card/);
    assert.match(html, /Longsword/);
    assert.match(html, /equipped-badge/);
    assert.match(html, /Equipped/);
  });

  it("world forge keeps its steps, voice panel and disabled submit", () => {
    const html = renderToString(
      createElement(WorldGenView, { onAccept: () => {}, onBack: () => {} }),
    );
    assert.match(html, /worldgen-panel/);
    assert.match(html, /Forge your world/);
    assert.match(html, /id="world-description"/);
    assert.match(html, /dm-voice/);
    assert.match(html, /DM voice/);
    assert.match(html, /Surprise me/);
    assert.match(html, /← Back/);
    assert.match(html, /disabled=""/);
  });

  it("hero forge keeps the guided wizard, progress and free-form escape", () => {
    store.clear();
    const html = renderToString(
      createElement(CharacterCreationView, {
        sessionId: "s1",
        onCharacterCreated: () => {},
        onBack: () => {},
      }),
    );
    assert.match(html, /character-panel/);
    assert.match(html, /Forge Your Hero/);
    assert.match(html, /wizard-progress/);
    assert.match(html, /Step[^0-9]*1[^0-9]*of[^0-9]*7/);
    assert.match(html, /id="character-name"/);
    assert.match(html, /Prefer to describe freely\?/);
    // No draft stored: the fill affordance must stay hidden.
    assert.doesNotMatch(html, /Fill with last values/);
  });
});

// ── CSS visual contract (palette-aware, motion-safe, hierarchy) ───────

const css = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
const ADVENTURE_MARKER = "/* ── Adventure surfaces";
const adventureStart = css.indexOf(ADVENTURE_MARKER);

describe("adventure surface visual contract", () => {
  it("defines the adventure section", () => {
    assert.ok(adventureStart !== -1, `missing marker ${ADVENTURE_MARKER}`);
  });

  const adventure = () => css.slice(adventureStart);

  /** Declaration block of the first rule whose selector list contains needle. */
  function rule(needle) {
    const section = adventure();
    const idx = section.indexOf(needle);
    assert.ok(idx !== -1, `missing ${needle} in adventure section`);
    const open = section.indexOf("{", idx);
    const close = section.indexOf("}", open);
    assert.ok(open !== -1 && close !== -1, `unterminated rule for ${needle}`);
    return section.slice(open + 1, close);
  }

  it("gives DM narration a serif book voice in a wider column", () => {
    assert.match(rule(".chat-message.gm .chat-prose"), /font-family:\s*Georgia/);
    assert.match(rule(".chat-message.gm"), /max-width:\s*92%/);
  });

  it("separates the composer from the transcript with a hairline", () => {
    assert.match(rule(".chat-form"), /border-top:\s*1px solid var\(--border\)/);
  });

  it("divides the stat block header from its body", () => {
    assert.match(rule(".sheet-header"), /border-bottom:\s*1px solid var\(--border\)/);
  });

  it("stacks ability cells label/score/modifier like a stat block", () => {
    const body = rule(".ability-grid li");
    assert.match(body, /flex-direction:\s*column/);
    assert.match(body, /align-items:\s*center/);
    assert.match(rule(".ability-score"), /font-weight:\s*700/);
  });

  it("renders HP and proficiency as chips", () => {
    assert.match(rule(".sheet-stats span"), /border-radius:\s*999px/);
  });

  it("makes the wizard step counter a chip and rules the wizard nav", () => {
    assert.match(rule(".wizard-progress"), /border-radius:\s*999px/);
    assert.match(rule(".wizard-nav"), /border-top:\s*1px solid var\(--border\)/);
  });

  it("insets generated previews one tone below their parent panel", () => {
    for (const selector of [".world-preview", ".class-preview", ".refine-preview"]) {
      assert.match(rule(selector), /background:\s*var\(--panel-2\)/, selector);
    }
  });

  it("sets setup, sheet and play headings in the display serif", () => {
    const body = rule(".worldgen-panel > h2");
    assert.match(body, /font-family:\s*Georgia/);
    assert.match(body, /color:\s*var\(--text\)/);
    for (const heading of [
      ".character-panel > h2",
      ".sheet-header h2",
      ".dm-style-panel > h2",
      ".inventory-panel > h2",
    ]) {
      assert.ok(adventure().includes(heading), `missing ${heading} in heading group`);
    }
  });

  it("groups roll sets without double spacing and avoids a modal shadow", () => {
    assert.match(rule(".roll-set"), /gap:\s*0\.5rem/);
    assert.match(rule(".roll-set .roll-card"), /margin-top:\s*0/);
    assert.doesNotMatch(css, /\.item-modal\s*\{[^}]*box-shadow\s*:/s);
  });

  it("keeps every adventure color palette-aware: no hard-coded hex", () => {
    assert.doesNotMatch(adventure(), /#[0-9a-fA-F]{3,8}\b/);
  });

  it("adds no decorative motion: die tumble stays the only animation, transitions stay <=150ms", () => {
    const animations = [...css.matchAll(/animation:\s*([^;]+);/g)].map((m) =>
      m[1].trim(),
    );
    for (const value of animations) {
      assert.ok(
        value === "none" || value.startsWith("die-tumble"),
        `unexpected animation: ${value}`,
      );
    }
    const transitions = [
      ...css.matchAll(/transition:\s*([^;]+);/gs),
    ].map((m) => m[1]);
    for (const value of transitions) {
      for (const duration of value.matchAll(/([\d.]+)(m?s)\b/g)) {
        const ms =
          duration[2] === "s" ? parseFloat(duration[1]) * 1000 : parseFloat(duration[1]);
        assert.ok(ms <= 150, `transition longer than 150ms: ${value}`);
      }
    }
  });
});
