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

const { default: SceneIllustration } = await server.ssrLoadModule(
  "/src/components/SceneIllustration.tsx",
);

function render(image) {
  return renderToString(createElement(SceneIllustration, { image }));
}

const OPENAI = { provider: "openai", model: "gpt-image-1.5", apiKey: "sk-img", baseUrl: "" };

const LOCAL = { provider: "local", model: "flux.1-schnell", apiKey: "", baseUrl: "http://localhost:8000/v1" };

describe("SceneIllustration SSR render", () => {
  it("shows off notice when image provider is off", () => {
    const html = render({ provider: "off", model: "", apiKey: "", baseUrl: "" });
    assert.match(html, /disabled|off/i);
    assert.doesNotMatch(html, /id="scene-illustration-prompt"/);
  });

  it("renders prompt field with maxLength 2000 and generate button when enabled", () => {
    const html = render(OPENAI);
    assert.match(html, /id="scene-illustration-prompt"/);
    assert.match(html, /maxlength="2000"/i);
    assert.match(html, /generate/i);
  });

  it("renders privacy/cost note naming the provider and per-image cost", () => {
    const html = render(OPENAI);
    assert.match(html, /sent to|provider/i);
    assert.match(html, /cost|billed|per image/i);
  });

  it("renders aria-busy, status and alert regions", () => {
    const html = render(OPENAI);
    assert.match(html, /aria-busy="false"/);
    assert.match(html, /role="status"/);
    assert.match(html, /role="alert"/);
  });

  it("renders local provider note with no cost", () => {
    const html = render(LOCAL);
    assert.match(html, /local/i);
    assert.match(html, /no cost/i);
  });

  it("renders a collapsible details wrapper", () => {
    const html = render(OPENAI);
    assert.match(html, /<details/);
  });
});

await server.close();
