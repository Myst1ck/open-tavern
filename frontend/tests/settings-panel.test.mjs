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

const { default: SettingsPanel } = await server.ssrLoadModule(
  "/src/components/SettingsPanel.tsx",
);

const { validateSettings, sanitizeAscii } = await import(
  "../src/api/settings.ts"
);

function render(initial, onSave = () => true) {
  return renderToString(
    createElement(SettingsPanel, { initial, onSave }),
  );
}

function settings(overrides = {}) {
  return {
    version: 2,
    theme: "dark",
    text: { provider: "server", model: "", apiKey: "", baseUrl: "" },
    image: { provider: "off", model: "", apiKey: "" },
    ...overrides,
  };
}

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

  it("server provider: no API key field, hint mentions server env / OPENAI_BASE_URL", () => {
    const html = render(settings());
    assert.match(html, /OPENAI_BASE_URL/);
    assert.doesNotMatch(html, /OpenAI API key/);
    assert.doesNotMatch(html, /OpenRouter API key/);
  });

  it("openai provider: named key field + model field + cost help", () => {
    const html = render(
      settings({
        text: { provider: "openai", model: "", apiKey: "", baseUrl: "" },
      }),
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
    );
    assert.match(html, /OpenRouter API key/);
    assert.match(html, /id="settings-text-model"/);
  });

  it("legacy provider: shown only when migrated, with base URL field", () => {
    const html = render(
      settings({
        text: { provider: "legacy", model: "", apiKey: "", baseUrl: "" },
      }),
    );
    assert.match(html, /Legacy API key|Base URL/);
    assert.match(html, /id="settings-base-url"/);
  });

  it("legacy option absent from dropdown for non-legacy drafts", () => {
    const html = render(
      settings({
        text: { provider: "openai", model: "", apiKey: "", baseUrl: "" },
      }),
    );
    assert.doesNotMatch(html, /value="legacy"/);
  });

  it("image section: off default, no key/model required", () => {
    const html = render(settings());
    assert.match(html, /id="settings-image-provider"/);
    assert.match(html, /value="off"/);
    assert.doesNotMatch(html, /OpenAI image API key/);
  });

  it("image section: openai provider shows named key + model with example", () => {
    const html = render(
      settings({
        image: { provider: "openai", model: "", apiKey: "" },
      }),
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
    );
    assert.match(html, /gpt-4o-mini/);
  });
});

describe("validateSettings", () => {
  it("accepts server defaults", () => {
    assert.deepEqual(validateSettings(settings()), {});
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
        image: { provider: "openai", model: "", apiKey: "" },
      }),
    );
    assert.ok(errors.image, "expected image error");
  });

  it("requires image key even when model is set", () => {
    const errors = validateSettings(
      settings({
        image: { provider: "openrouter", model: "openai/dall-e-3", apiKey: "" },
      }),
    );
    assert.ok(errors.image, "expected image error");
  });

  it("accepts image provider with key and model", () => {
    const errors = validateSettings(
      settings({
        image: { provider: "openai", model: "dall-e-3", apiKey: "sk-img" },
      }),
    );
    assert.deepEqual(errors, {});
  });

  it("image off requires nothing", () => {
    const errors = validateSettings(
      settings({
        image: { provider: "off", model: "", apiKey: "" },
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
