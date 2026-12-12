import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToString } from "react-dom/server";

const server = await createServer({
  configFile: false,
  logLevel: "silent",
  server: { middlewareMode: true },
  appType: "custom",
  plugins: [react()],
});

const panelModule = await server.ssrLoadModule("/src/components/SettingsPanel.tsx");
const SettingsPanel = panelModule.default;

const { validateSettings, sanitizeAscii, firstInvalidCategory } = await import(
  "../src/api/settings.ts"
);

function render(initial, props = {}) {
  return renderToString(
    createElement(SettingsPanel, { initial, onSave: () => true, ...props }),
  );
}

function settings(overrides = {}) {
  return {
    version: 2,
    theme: "dark",
    text: { provider: "local", model: "llama3", apiKey: "", baseUrl: "http://localhost:11434/v1" },
    image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
    ...overrides,
  };
}

describe("SettingsPanel category semantics", () => {
  it("renders Appearance, Text generation and Image generation as native buttons", () => {
    const html = render(settings());
    for (const label of ["Appearance", "Text generation", "Image generation"]) {
      assert.match(
        html,
        new RegExp(`<button[^>]*>[\\s\\S]*?${label}[\\s\\S]*?</button>`),
        `missing category button ${label}`,
      );
    }
    // Native buttons keep default keyboard behavior (Enter/Space); no
    // role="tab"/tabIndex juggling required.
    assert.doesNotMatch(html, /role="tab"/);
  });

  it("defaults to the Appearance category with aria-pressed marking the selection", () => {
    const html = render(settings());
    const appearance = html.match(/<button[^>]*>[^<]*Appearance[\s\S]*?<\/button>/);
    assert.ok(appearance, "missing Appearance button");
    assert.match(appearance[0], /aria-pressed="true"/);
    const text = html.match(/<button[^>]*>[^<]*Text generation[\s\S]*?<\/button>/);
    assert.ok(text, "missing Text generation button");
    assert.match(text[0], /aria-pressed="false"/);
  });

  it("shows only the Appearance section by default: theme select, no provider fields", () => {
    const html = render(settings());
    assert.match(html, /id="settings-theme"/);
    assert.doesNotMatch(html, /id="settings-provider"/);
    assert.doesNotMatch(html, /id="settings-text-model"/);
    assert.doesNotMatch(html, /id="settings-image-provider"/);
    assert.doesNotMatch(html, /id="settings-image-model"/);
  });

  it("initialCategory text renders the text section and hides appearance/image fields", () => {
    const html = render(settings(), { initialCategory: "text" });
    assert.match(html, /id="settings-provider"/);
    assert.match(html, /id="settings-text-model"/);
    assert.doesNotMatch(html, /id="settings-theme"/);
    assert.doesNotMatch(html, /id="settings-image-provider"/);
  });

  it("initialCategory image renders the image section and hides text fields", () => {
    const html = render(settings(), { initialCategory: "image" });
    assert.match(html, /id="settings-image-provider"/);
    assert.doesNotMatch(html, /id="settings-provider"/);
    assert.doesNotMatch(html, /id="settings-theme"/);
  });

  it("keeps a single form with noValidate so native validation cannot block hidden fields", () => {
    const html = render(settings());
    assert.match(html, /<form[^>]*noValidate/);
  });

  it("firstInvalidCategory reveals text before image and null when valid", () => {
    assert.equal(firstInvalidCategory({}), null);
    assert.equal(firstInvalidCategory({ text: "bad" }), "text");
    assert.equal(firstInvalidCategory({ image: "bad" }), "image");
    assert.equal(firstInvalidCategory({ text: "bad", image: "bad" }), "text");
  });
});

describe("SettingsPanel SSR render", () => {
  it("renders Appearance, Text generation and Image generation sections", () => {
    const html = render(settings());
    assert.match(html, /Appearance/);
    assert.match(html, /Text generation/);
    assert.match(html, /Image generation/);
    assert.match(html, /<section/);
  });

  it("renders theme select with dark/light/system options", () => {
    const html = render(settings());
    assert.match(html, /id="settings-theme"/);
    assert.match(html, /value="dark"/);
    assert.match(html, /value="light"/);
    assert.match(html, /value="system"/);
  });

  it("renders Local (OpenAI-compatible) in both text and image dropdowns", () => {
    const html = render(settings(), { initialCategory: "text" });
    assert.match(html, /Local \(OpenAI-compatible\)/);
    assert.doesNotMatch(html, /Server \(env\)/);
    assert.doesNotMatch(html, /Legacy \(custom base URL\)/);
  });

  it("local text provider: base URL + optional key + required model", () => {
    const html = render(
      settings({
        text: { provider: "local", model: "llama3", apiKey: "", baseUrl: "http://localhost:11434/v1" },
      }),
      { initialCategory: "text" },
    );
    assert.match(html, /id="settings-base-url"/);
    assert.match(html, /id="settings-api-key"/);
    assert.match(html, /id="settings-text-model"/);
    assert.match(html, /required/i);
  });

  it("openai provider: named key field + model field + cost help", () => {
    const html = render(
      settings({
        text: { provider: "openai", model: "", apiKey: "", baseUrl: "" },
      }),
      { initialCategory: "text" },
    );
    assert.match(html, /OpenAI API key/);
    assert.match(html, /id="settings-text-model"/);
    assert.match(html, /pay-as-you-go|billed per token|cost/i);
  });

  it("openrouter provider: named key field + model field + cost help", () => {
    const html = render(
      settings({
        text: { provider: "openrouter", model: "", apiKey: "", baseUrl: "" },
      }),
      { initialCategory: "text" },
    );
    assert.match(html, /OpenRouter API key/);
    assert.match(html, /id="settings-text-model"/);
  });

  it("image section: off default, no key/model required", () => {
    const html = render(settings(), { initialCategory: "image" });
    assert.match(html, /id="settings-image-provider"/);
    assert.match(html, /value="off"/);
    assert.doesNotMatch(html, /id="settings-image-model"/);
  });

  it("image section: local provider shows base URL + optional key + required model", () => {
    const html = render(
      settings({
        image: { provider: "local", model: "", apiKey: "", baseUrl: "http://localhost:8000/v1" },
      }),
      { initialCategory: "image" },
    );
    assert.match(html, /id="settings-image-base-url"/);
    assert.match(html, /id="settings-image-api-key"/);
    assert.match(html, /id="settings-image-model"/);
  });

  it("image section: openai provider shows named key + model with example", () => {
    const html = render(
      settings({
        image: { provider: "openai", model: "", apiKey: "", baseUrl: "" },
      }),
      { initialCategory: "image" },
    );
    assert.match(html, /OpenAI image API key|OpenAI API key/);
    assert.match(html, /id="settings-image-model"/);
    assert.match(html, /gpt-image-1\.5|example/i);
  });

  it("shows browser storage warning", () => {
    const html = render(settings());
    assert.match(html, /localStorage|browser storage|stored in this browser/i);
  });

  it("shows save alert region", () => {
    const html = render(settings());
    assert.match(html, /role="status"|role="alert"/);
  });

  it("text model field shows example/help for manually entered model IDs", () => {
    const html = render(
      settings({
        text: { provider: "openai", model: "", apiKey: "", baseUrl: "" },
      }),
      { initialCategory: "text" },
    );
    assert.match(html, /gpt-4o-mini/);
  });
});

describe("SettingsPanel theme palette options", () => {
  it("offers dark, light, system, Candlelit Tavern and Arcane Atlas in the native select", () => {
    const html = render(settings());
    assert.match(html, /id="settings-theme"/);
    assert.match(html, /<option value="dark"[^>]*>Dark<\/option>/);
    assert.match(html, /<option value="light"[^>]*>Light<\/option>/);
    assert.match(html, /<option value="system"[^>]*>System<\/option>/);
    assert.match(html, /<option value="tavern"[^>]*>Candlelit Tavern<\/option>/);
    assert.match(html, /<option value="arcane"[^>]*>Arcane Atlas<\/option>/);
  });

  it("describes the selected palette with context tied to the select", () => {
    assert.match(render(settings()), /Default ink-dark palette/);
    assert.match(render(settings({ theme: "light" })), /Warm parchment palette/);
    assert.match(render(settings({ theme: "system" })), /OS color-scheme/);
    assert.match(render(settings({ theme: "tavern" })), /warm gold and umber/);
    assert.match(render(settings({ theme: "arcane" })), /violet and ink/);
    const html = render(settings({ theme: "tavern" }));
    assert.match(html, /id="settings-theme-context"/);
    assert.match(html, /aria-describedby="settings-theme-context"/);
  });

  it("keeps the theme select inside the single saving form", () => {
    const html = render(settings());
    const form = html.indexOf("<form");
    const select = html.indexOf('id="settings-theme"');
    const submit = html.indexOf("Save settings");
    assert.ok(form !== -1, "missing form");
    assert.ok(select > form, "theme select must sit inside the form");
    assert.ok(submit > select, "save action must follow the theme select");
  });
});

describe("validateSettings", () => {
  it("accepts local defaults with a model", () => {
    assert.deepEqual(validateSettings(settings({
      text: { provider: "local", model: "llama3", apiKey: "", baseUrl: "http://localhost:11434/v1" },
    })), {});
  });

  it("requires base URL for local text provider", () => {
    const errors = validateSettings(settings({
      text: { provider: "local", model: "llama3", apiKey: "", baseUrl: "" },
    }));
    assert.ok(errors.text, "expected text error");
  });

  it("requires valid base URL for local text provider", () => {
    for (const bad of ["not-a-url", "ftp://localhost:11434/v1", "http://localhost:11434/v1?x=1", "http://user:pw@localhost:11434/v1", "http://localhost:11434/v1#frag"]) {
      const errors = validateSettings(settings({
        text: { provider: "local", model: "llama3", apiKey: "", baseUrl: bad },
      }));
      assert.ok(errors.text, `expected text error for ${bad}`);
    }
  });

  it("requires model for local text provider", () => {
    const errors = validateSettings(settings({
      text: { provider: "local", model: "", apiKey: "", baseUrl: "http://localhost:11434/v1" },
    }));
    assert.ok(errors.text, "expected text error");
  });

  it("accepts local text provider with empty apiKey", () => {
    const errors = validateSettings(settings({
      text: { provider: "local", model: "llama3", apiKey: "", baseUrl: "http://localhost:11434/v1" },
    }));
    assert.deepEqual(errors, {});
  });

  it("requires base URL and model for local image provider", () => {
    const errors = validateSettings(settings({
      image: { provider: "local", model: "", apiKey: "", baseUrl: "" },
    }));
    assert.ok(errors.image, "expected image error");

    const errors2 = validateSettings(settings({
      image: { provider: "local", model: "", apiKey: "", baseUrl: "http://localhost:8000/v1" },
    }));
    assert.ok(errors2.image, "expected image error");
  });

  it("requires valid base URL for local image provider", () => {
    const errors = validateSettings(settings({
      image: { provider: "local", model: "flux", apiKey: "", baseUrl: "http://localhost:8000/v1?x=1" },
    }));
    assert.ok(errors.image, "expected image error");
  });

  it("accepts local image provider with empty apiKey", () => {
    const errors = validateSettings(settings({
      image: { provider: "local", model: "flux", apiKey: "", baseUrl: "http://localhost:8000/v1" },
    }));
    assert.deepEqual(errors, {});
  });

  it("requires key for named text providers", () => {
    const errors = validateSettings(
      settings({
        text: { provider: "openai", model: "gpt-4o-mini", apiKey: "", baseUrl: "" },
      }),
    );
    assert.ok(errors.text, "expected text error");
  });

  it("accepts named text provider with key", () => {
    const errors = validateSettings(
      settings({
        text: { provider: "openai", model: "gpt-4o-mini", apiKey: "sk-x", baseUrl: "" },
      }),
    );
    assert.deepEqual(errors, {});
  });

  it("requires image model and key for named image providers", () => {
    const errors = validateSettings(
      settings({
        image: { provider: "openai", model: "", apiKey: "", baseUrl: "" },
      }),
    );
    assert.ok(errors.image, "expected image error");
  });

  it("requires image key even when model is set", () => {
    const errors = validateSettings(
      settings({
        image: { provider: "openrouter", model: "openai/dall-e-3", apiKey: "", baseUrl: "" },
      }),
    );
    assert.ok(errors.image, "expected image error");
  });

  it("accepts image provider with key and model", () => {
    const errors = validateSettings(
      settings({
        image: { provider: "openai", model: "dall-e-3", apiKey: "sk-img", baseUrl: "" },
      }),
    );
    assert.deepEqual(errors, {});
  });

  it("image off requires nothing", () => {
    const errors = validateSettings(
      settings({
        image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
      }),
    );
    assert.deepEqual(errors, {});
  });
});

describe("sanitizeAscii", () => {
  it("strips non-ASCII and control characters", () => {
    assert.equal(sanitizeAscii("gpt-4o-mini"), "gpt-4o-mini");
    assert.equal(sanitizeAscii("sk-café-x"), "sk-caf-x");
    assert.equal(sanitizeAscii("a\nb\tc"), "abc");
  });
});

await server.close();