/* global URL */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
const { buildCredentialOps, credentialSettingsBody } = await server.ssrLoadModule(
  "/src/api/sync.ts",
);

const {
  validateSettings,
  sanitizeAscii,
  firstInvalidCategory,
  stripUnchangedSectionErrors,
} = await import("../src/api/settings.ts");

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

describe("buildCredentialOps", () => {
  const base = {
    textEdited: false,
    textKey: "",
    removeText: false,
    imageEdited: false,
    imageKey: "",
    removeImage: false,
  };

  it("keeps a blank unedited slot (saved or not) without uploading", () => {
    assert.deepEqual(buildCredentialOps(base), {
      text: { action: "keep" },
      image: { action: "keep" },
    });
  });

  it("uploads only a user-edited non-blank key", () => {
    const ops = buildCredentialOps({ ...base, textEdited: true, textKey: "sk-new" });
    assert.deepEqual(ops.text, { action: "set", apiKey: "sk-new" });
    assert.equal(ops.image.action, "keep");
  });

  it("sends remove for a staged removal, even over a typed key", () => {
    const ops = buildCredentialOps({ ...base, removeText: true, textEdited: true, textKey: "sk-x" });
    assert.deepEqual(ops.text, { action: "remove" });
  });

  it("never auto-uploads an unchanged legacy local key", () => {
    const ops = buildCredentialOps({
      ...base,
      textKey: "sk-legacy",
      imageKey: "sk-legacy-img",
      imageEdited: false,
    });
    assert.deepEqual(ops, { text: { action: "keep" }, image: { action: "keep" } });
    assert.equal(JSON.stringify(ops).includes("sk-legacy"), false);
  });

  it("treats an edited-but-blank slot as keep", () => {
    const ops = buildCredentialOps({ ...base, textEdited: true, textKey: "   " });
    assert.equal(ops.text.action, "keep");
  });

  it("credentialSettingsBody carries the whitelist plus explicit ops, no stray apiKey", () => {
    const draft = {
      version: 2,
      theme: "dark",
      text: { provider: "openai", model: "gpt-x", apiKey: "sk-new", baseUrl: "" },
      image: { provider: "off", model: "", apiKey: "", baseUrl: "" },
    };
    const ops = buildCredentialOps({ ...base, textEdited: true, textKey: "sk-new" });
    assert.deepEqual(credentialSettingsBody(draft, ops), {
      theme: "dark",
      text: { provider: "openai", model: "gpt-x", baseUrl: "" },
      image: { provider: "off", model: "", baseUrl: "" },
      credentials: {
        text: { action: "set", apiKey: "sk-new" },
        image: { action: "keep" },
      },
    });
  });
});

describe("validateSettings with synced slots", () => {
  it("accepts a blank key for a synced-saved text slot (blank = keep)", () => {
    const errors = validateSettings(
      settings({ text: { provider: "openai", model: "", apiKey: "", baseUrl: "" } }),
      { textSaved: true },
    );
    assert.equal(errors.text, undefined);
  });

  it("still requires a key for named providers without the sync flag", () => {
    const errors = validateSettings(
      settings({ text: { provider: "openai", model: "", apiKey: "", baseUrl: "" } }),
    );
    assert.ok(errors.text, "expected text error");
  });

  it("accepts a blank key for a synced-saved image slot", () => {
    const errors = validateSettings(
      settings({ image: { provider: "openai", model: "dall-e-3", apiKey: "", baseUrl: "" } }),
      { imageSaved: true },
    );
    assert.equal(errors.image, undefined);
  });

  it("ignores the sync flag for unnamed (local) providers", () => {
    const errors = validateSettings(
      settings({ text: { provider: "local", model: "llama3", apiKey: "", baseUrl: "http://localhost:11434/v1" } }),
      { textSaved: true },
    );
    assert.deepEqual(errors, {});
  });
});

describe("SettingsPanel account credential sync UI", () => {
  const savedSync = { available: true, text: { saved: true }, image: { saved: false } };

  it("saved slot: shows Saved to account, blank replacement placeholder and Remove key from account", () => {
    const html = render(
      settings({ text: { provider: "openai", model: "", apiKey: "", baseUrl: "" } }),
      { initialCategory: "text", credentialSync: savedSync },
    );
    assert.match(html, /Saved to account/);
    assert.match(html, /Leave blank to keep saved key/);
    assert.match(html, /<button[^>]*>Remove key from account<\/button>/);
  });

  it("never renders a saved key value anywhere", () => {
    const html = render(
      settings({ text: { provider: "openai", model: "", apiKey: "", baseUrl: "" } }),
      { initialCategory: "text", credentialSync: savedSync },
    );
    assert.doesNotMatch(html, /sk-secret/);
    assert.doesNotMatch(html, /value="sk/);
  });

  it("unsaved slot: normal field, no saved markers", () => {
    const html = render(
      settings({ image: { provider: "openai", model: "", apiKey: "", baseUrl: "" } }),
      { initialCategory: "image", credentialSync: savedSync },
    );
    assert.doesNotMatch(html, /Saved to account/);
    assert.doesNotMatch(html, /Remove key from account/);
  });

  it("sync unavailable: browser-only indication, keys not copied automatically", () => {
    const html = render(settings(), {
      credentialSync: { available: false, text: { saved: false }, image: { saved: false } },
    });
    assert.match(html, /browser-only|stays in this browser/i);
    assert.match(html, /not copied automatically/);
    assert.doesNotMatch(html, /Saved to account/);
    assert.doesNotMatch(html, /Remove key from account/);
    assert.doesNotMatch(html, /Undo removal/);
  });

  it("sync unavailable: named provider renders a normal editable key field, no saved markers", () => {
    const html = render(
      settings({ text: { provider: "openai", model: "", apiKey: "", baseUrl: "" } }),
      {
        initialCategory: "text",
        credentialSync: { available: false, text: { saved: false }, image: { saved: false } },
      },
    );
    assert.match(html, /browser-only|stays in this browser/i);
    assert.match(html, /id="settings-api-key"/);
    const tag = html.match(/<input[^>]*id="settings-api-key"[^>]*>/);
    assert.ok(tag, "missing key input");
    assert.match(tag[0], /^<input/, "key field is a native input");
    assert.doesNotMatch(tag[0], /disabled|readonly/, "key field stays normally editable");
    assert.doesNotMatch(html, /Saved to account/);
    assert.doesNotMatch(html, /Remove key from account/);
    assert.doesNotMatch(html, /Undo removal/);
    assert.doesNotMatch(html, /Will be removed on save/);
  });

  it("named key fields carry no native required: submit validation is the single source of truth", () => {
    // Unsaved slots are the case that used to render native required.
    const textHtml = render(
      settings({ text: { provider: "openai", model: "", apiKey: "", baseUrl: "" } }),
      { initialCategory: "text", credentialSync: { available: true, text: { saved: false }, image: { saved: false } } },
    );
    const textTag = textHtml.match(/<input[^>]*id="settings-api-key"[^>]*>/);
    assert.ok(textTag, "missing text key input");
    assert.doesNotMatch(textTag[0], /required/, "text key must not use native required");

    const imageHtml = render(
      settings({ image: { provider: "openai", model: "dall-e-3", apiKey: "", baseUrl: "" } }),
      { initialCategory: "image", credentialSync: { available: true, text: { saved: false }, image: { saved: false } } },
    );
    const imageTag = imageHtml.match(/<input[^>]*id="settings-image-api-key"[^>]*>/);
    assert.ok(imageTag, "missing image key input");
    assert.doesNotMatch(imageTag[0], /required/, "image key must not use native required");
  });

  it("anonymous render is unchanged: no sync markers, storage warning stays", () => {
    const html = render(settings(), { initialCategory: "text" });
    assert.doesNotMatch(html, /Saved to account/);
    assert.doesNotMatch(html, /Remove key from account/);
    assert.doesNotMatch(html, /browser-only/);
    assert.match(html, /localStorage/);
  });

  it("explicit null credentialSync follows the same contract: generic browser-storage warning", () => {
    const html = render(settings(), { initialCategory: "text", credentialSync: null });
    assert.match(html, /localStorage/);
    assert.doesNotMatch(html, /browser-only/);
    assert.doesNotMatch(html, /Saved to account/);
    assert.doesNotMatch(html, /Remove key from account/);
    assert.doesNotMatch(html, /Undo removal/);
  });
});

describe("stripUnchangedSectionErrors", () => {
  const namedText = { provider: "openai", model: "gpt-4o-mini", apiKey: "", baseUrl: "" };
  const keyError = { text: "OpenAI API key is required." };

  it("keeps the error for an unchanged named-provider slot with a blank key and no saved key", () => {
    const draft = settings({ text: namedText });
    const out = stripUnchangedSectionErrors(keyError, draft, draft, {});
    assert.equal(out.text, "OpenAI API key is required.");
  });

  it("keeps the error after a key removal: baseline blank key, saved flag cleared", () => {
    const draft = settings({ text: namedText });
    const out = stripUnchangedSectionErrors(keyError, draft, draft, { textSaved: false });
    assert.equal(out.text, "OpenAI API key is required.");
  });

  it("strips the error for an unchanged named slot with a synced-saved key (blank = keep)", () => {
    const draft = settings({ text: namedText });
    const out = stripUnchangedSectionErrors(keyError, draft, draft, { textSaved: true });
    assert.equal(out.text, undefined);
  });

  it("strips the error for an unchanged named slot with a browser-local key", () => {
    const draft = settings({ text: { ...namedText, apiKey: "sk-local" } });
    const out = stripUnchangedSectionErrors({ text: "x" }, draft, draft, {});
    assert.equal(out.text, undefined);
  });

  it("strips errors for an unchanged local section so theme-only saves are not blocked", () => {
    const draft = settings({
      text: { provider: "local", model: "", apiKey: "", baseUrl: "" },
    });
    const out = stripUnchangedSectionErrors(
      { text: "Local base URL is required." },
      draft,
      draft,
      {},
    );
    assert.equal(out.text, undefined);
  });

  it("keeps errors for a section that changed from the saved baseline", () => {
    const draft = settings({ text: namedText });
    const saved = settings({ text: { ...namedText, apiKey: "sk-old" } });
    const out = stripUnchangedSectionErrors({ text: "err" }, draft, saved, {});
    assert.equal(out.text, "err");
  });

  it("keeps the image error for an unchanged named image slot with a blank key", () => {
    const draft = settings({
      image: { provider: "openrouter", model: "dall-e-3", apiKey: "", baseUrl: "" },
    });
    const out = stripUnchangedSectionErrors(
      { image: "OpenRouter image API key is required." },
      draft,
      draft,
      {},
    );
    assert.equal(out.image, "OpenRouter image API key is required.");
  });

  it("does not mutate the input errors object", () => {
    const draft = settings({ text: namedText });
    const input = { ...keyError };
    stripUnchangedSectionErrors(input, draft, draft, { textSaved: true });
    assert.deepEqual(input, keyError);
  });
});

describe("SettingsPanel key input required markers", () => {
  function inputTag(html, id) {
    const tag = html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`));
    assert.ok(tag, `missing input ${id}`);
    return tag[0];
  }

  it("named text key input carries no native required marker after removal (no saved key)", () => {
    const html = render(
      settings({ text: { provider: "openai", model: "", apiKey: "", baseUrl: "" } }),
      { initialCategory: "text", credentialSync: { available: true, text: { saved: false }, image: { saved: false } } },
    );
    assert.doesNotMatch(inputTag(html, "settings-api-key"), /required/);
  });

  it("named image key input carries no native required marker after removal (no saved key)", () => {
    const html = render(
      settings({ image: { provider: "openai", model: "dall-e-3", apiKey: "", baseUrl: "" } }),
      { initialCategory: "image", credentialSync: { available: true, text: { saved: false }, image: { saved: false } } },
    );
    assert.doesNotMatch(inputTag(html, "settings-image-api-key"), /required/);
  });

  it("named key inputs carry no required marker even with a synced-saved key", () => {
    const savedSync = { available: true, text: { saved: true }, image: { saved: true } };
    const textHtml = render(
      settings({ text: { provider: "openai", model: "", apiKey: "", baseUrl: "" } }),
      { initialCategory: "text", credentialSync: savedSync },
    );
    assert.doesNotMatch(inputTag(textHtml, "settings-api-key"), /required/);
    const imageHtml = render(
      settings({ image: { provider: "openai", model: "dall-e-3", apiKey: "", baseUrl: "" } }),
      { initialCategory: "image", credentialSync: savedSync },
    );
    assert.doesNotMatch(inputTag(imageHtml, "settings-image-api-key"), /required/);
  });

  it("keeps required on the local base URL input", () => {
    const html = render(settings(), { initialCategory: "text" });
    assert.match(inputTag(html, "settings-base-url"), /required/);
  });
});

describe("SettingsPanel browser-only flow with credentialSync available=false", () => {
  it("shows the browser-only note and no Saved to account / Remove markers in the text section", () => {
    const html = render(
      settings({ text: { provider: "openai", model: "", apiKey: "", baseUrl: "" } }),
      {
        initialCategory: "text",
        credentialSync: { available: false, text: { saved: true }, image: { saved: true } },
      },
    );
    assert.match(html, /browser-only|stays in this browser/i);
    const keyTag = html.match(/<input[^>]*id="settings-api-key"[^>]*>/)?.[0];
    assert.ok(keyTag, "editable key field stays present");
    assert.doesNotMatch(
      keyTag,
      /disabled|readonly|tabindex="-1"/,
      "browser-only key field is a normal editable input",
    );
    assert.doesNotMatch(html, /Saved to account/);
    assert.doesNotMatch(html, /Remove key from account/);
    assert.doesNotMatch(html, /Undo removal/);
  });

  it("shows the browser-only note and no saved markers in the image section", () => {
    const html = render(
      settings({ image: { provider: "local", model: "flux", apiKey: "", baseUrl: "http://localhost:8000/v1" } }),
      {
        initialCategory: "image",
        credentialSync: { available: false, text: { saved: true }, image: { saved: true } },
      },
    );
    assert.match(html, /browser-only|stays in this browser/i);
    const keyTag = html.match(/<input[^>]*id="settings-image-api-key"[^>]*>/)?.[0];
    assert.ok(keyTag, "editable key field stays present");
    assert.doesNotMatch(
      keyTag,
      /disabled|readonly|tabindex="-1"/,
      "browser-only key field is a normal editable input",
    );
    assert.doesNotMatch(html, /Saved to account/);
    assert.doesNotMatch(html, /Remove key from account/);
    assert.doesNotMatch(html, /Undo removal/);
  });
});

describe("SettingsPanel keyboard accessibility", () => {
  const savedSync = { available: true, text: { saved: true }, image: { saved: true } };

  function inputTag(html, id) {
    const tag = html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`));
    assert.ok(tag, `missing input ${id}`);
    return tag[0];
  }

  it("key inputs are native inputs with no tabindex override", () => {
    const textHtml = render(
      settings({ text: { provider: "openai", model: "", apiKey: "", baseUrl: "" } }),
      { initialCategory: "text", credentialSync: savedSync },
    );
    const textTag = inputTag(textHtml, "settings-api-key");
    assert.match(textTag, /^<input/);
    assert.doesNotMatch(textTag, /tabindex/i);
    assert.doesNotMatch(textTag, /disabled/, "actionable key input must not be disabled");

    const imageHtml = render(
      settings({ image: { provider: "openai", model: "dall-e-3", apiKey: "", baseUrl: "" } }),
      { initialCategory: "image", credentialSync: savedSync },
    );
    const imageTag = inputTag(imageHtml, "settings-image-api-key");
    assert.match(imageTag, /^<input/);
    assert.doesNotMatch(imageTag, /tabindex/i);
    assert.doesNotMatch(imageTag, /disabled/, "actionable key input must not be disabled");
  });

  it("Remove key from account is a native button with no tabindex override", () => {
    const html = render(
      settings({ text: { provider: "openai", model: "", apiKey: "", baseUrl: "" } }),
      { initialCategory: "text", credentialSync: savedSync },
    );
    const tag = html.match(/<button[^>]*>[\s\S]*?Remove key from account[\s\S]*?<\/button>/);
    assert.ok(tag, "missing Remove key from account button");
    assert.match(tag[0], /^<button/, "Remove key from account is a native button");
    assert.doesNotMatch(tag[0], /tabindex/i);
    assert.doesNotMatch(tag[0], /disabled/, "actionable Remove button must not be disabled");
  });
});

describe("settings focus-visible and narrow-viewport styles", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

  it("settings inputs and selects get a visible :focus-visible outline in the accent color", () => {
    assert.match(css, /--accent: #7aa2f7/);
    assert.match(
      css,
      /\.settings-section select:focus-visible,\s*\.settings-section input:focus-visible \{\s*outline: 2px solid var\(--accent\)/,
    );
    // Remove/Undo/category buttons are covered by the global button:focus-visible.
    assert.match(css, /button:focus-visible,\s*\n?[\s\S]*?outline: 2px solid var\(--accent\)/);
  });

  it("a max-width media query stacks settings actions and tightens sections on narrow viewports", () => {
    assert.match(
      css,
      /@media \(max-width: 480px\) \{\s*\.settings-section \{\s*padding: 1rem 0\.9rem 0\.8rem;/,
    );
    assert.match(
      css,
      /@media \(max-width: 480px\) \{[\s\S]*?\.settings-actions \{\s*flex-direction: column;\s*align-items: stretch;/,
    );
    // Base rules keep every control single-column and full-width at ~375px.
    assert.match(css, /\.settings-section \{[\s\S]*?flex-direction: column;/);
    assert.match(
      css,
      /\.settings-section input\[type="text"\],\s*\.settings-section input\[type="password"\] \{\s*width: 100%;/,
    );
  });
});

describe("settings narrow-viewport and remove-button CSS contract", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const narrowMatches = [
    ...css.matchAll(/@media \(max-width: 480px\) \{([\s\S]*?)\n\}/g),
  ];
  const narrowBlocks = narrowMatches.map((match) => match[1]);

  it("narrow toast spans the bottom with side insets and the page pads Save clear above it", () => {
    const override = narrowBlocks.find((block) => /\.update-toast \{/.test(block));
    assert.ok(override, "a 480px block must reposition .update-toast");
    const rule = override.match(/\.update-toast \{([^}]*)\}/);
    assert.ok(rule, "narrow .update-toast rule is malformed");
    assert.match(rule[1], /left: 1rem/);
    assert.match(rule[1], /right: 1rem/);
    assert.match(rule[1], /max-width: none/, "toast spans the narrow viewport with side insets");
    assert.doesNotMatch(
      rule[1],
      /bottom:/,
      "toast stays bottom-anchored from the base rule; clearance comes from page padding",
    );
    const page = narrowBlocks
      .find((block) => /\.settings-page \{/.test(block))
      ?.match(/\.settings-page \{([^}]*)\}/);
    assert.ok(page, "a 480px block must pad .settings-page");
    assert.match(
      page[1],
      /padding-bottom: 6rem/,
      "Save can always scroll clear above the fixed toast",
    );
  });

  it("desktop toast stays the corner-anchored card", () => {
    assert.match(css, /\.update-toast \{[^}]*bottom: 1rem;/);
    assert.match(css, /\.update-toast \{[^}]*max-width: min\(90vw, 360px\);/);
  });

  it("narrow toast override comes after the base .update-toast rule (source order wins)", () => {
    const basePos = css.search(/\.update-toast \{[\s\S]*?position: fixed;/);
    assert.notEqual(basePos, -1, "base .update-toast rule missing");
    const match = narrowMatches.find((m) => /\.update-toast \{/.test(m[1]));
    assert.ok(match, "narrow .update-toast override missing");
    assert.ok(
      match.index > basePos,
      "the 480px override must follow the base rule: same specificity, later source wins",
    );
  });

  it("narrow tabs stay one row: three equal columns, no wrapped orphan, no overflow", () => {
    const block = narrowBlocks.find((b) => /\.settings-categories \{/.test(b));
    assert.ok(block, "a 480px block must pin .settings-categories to one row");
    assert.match(
      block,
      /\.settings-categories \{[^}]*flex-wrap: nowrap;/,
      "categories never wrap onto a second line",
    );
    const cat = block.match(/\.settings-category \{([^}]*)\}/);
    assert.ok(cat, "narrow block must resize .settings-category");
    assert.match(cat[1], /font-size: 0\.8rem/, "labels shrink to fit three columns at 375px");
    assert.match(cat[1], /letter-spacing: 0;/, "tracking drops so labels fit");
    assert.match(cat[1], /min-width: 0;/, "columns can shrink below min-content: no horizontal overflow");
    // The base rule sets white-space: nowrap; a shrunk column with nowrap text
    // spills past the viewport instead of wrapping, so narrow must re-enable wrap.
    assert.match(cat[1], /white-space: normal;/, "labels may wrap: nowrap would spill past 375px");
    assert.match(cat[1], /overflow-wrap: anywhere;/, "long labels break inside the column");
    assert.match(cat[1], /line-height: 1\.15;/, "wrapped labels stay compact");
    assert.match(cat[1], /flex: 1 1 0;/, "equal columns share the row from zero basis");
    const baseCat = css.search(/\.settings-category \{/);
    assert.notEqual(baseCat, -1, "base .settings-category rule missing");
    assert.ok(
      css.indexOf(cat[0]) > baseCat,
      "narrow .settings-category override must follow the base rule: later source wins",
    );
  });

  it("narrow header fits 375px: smaller title, non-shrinking account button, nowrap kept", () => {
    const block = narrowBlocks.find((b) => /\.app-header \{/.test(b));
    assert.ok(block, "a 480px block must tighten .app-header");
    const h1 = block.match(/\.app-header h1 \{([^}]*)\}/);
    assert.ok(h1, "narrow block must resize .app-header h1");
    assert.match(h1[1], /font-size: 0\.9rem;/, "title shrinks so brand + both buttons fit 375px");
    assert.match(h1[1], /white-space: nowrap;/, "title stays on one line");
    const account = block.match(/\.account-open \{([^}]*)\}/);
    assert.ok(account, "narrow block must pin .account-open");
    assert.match(
      account[1],
      /flex-shrink: 0;/,
      "account button never shrinks: its nowrap label would slide under Install app",
    );
    assert.match(account[1], /font-size: 0\.75rem;/, "account label shrinks with the header");
    assert.match(account[1], /white-space: nowrap;/, "account label stays one line");
    assert.match(css, /\.account-open \{[^}]*white-space: nowrap;/, "base keeps nowrap on account");
  });

  it("scoped remove-button rule wins the cascade: content width inside the flex section", () => {
    const base = css.search(/\.settings-key-remove \{/);
    assert.notEqual(base, -1, "base .settings-key-remove rule missing");
    const scoped = css.match(/\.settings-section \.settings-key-remove \{([^}]*)\}/);
    assert.ok(scoped, "missing scoped .settings-section .settings-key-remove rule");
    assert.ok(
      css.indexOf(scoped[0]) > base,
      "scoped rule must follow the base rule: same intent, higher specificity, later source",
    );
    assert.match(scoped[1], /align-self: flex-start;/, "column stretch must not apply");
    assert.match(scoped[1], /width: auto;/, "explicit auto width beats any stretched default");
  });

  it("offline-ready toast auto-dismisses so it cannot park over a field being edited", () => {
    const src = readFileSync(
      new URL("../src/components/UpdateToast.tsx", import.meta.url),
      "utf8",
    );
    assert.match(src, /useEffect\(/, "the timer lives in an effect");
    assert.match(src, /if \(!offlineReady\)/, "only the offline-ready variant auto-dismisses");
    assert.match(src, /setTimeout\([\s\S]*?6000[\s\S]*?\)/, "auto-dismiss around six seconds");
    assert.match(src, /setOfflineReady\(false\)/, "timer closes via the existing state setter");
    assert.match(src, /clearTimeout/, "timer is cleaned up on unmount or dismiss");
  });

  it("Remove key from account is an outline secondary action, not the accent primary fill", () => {
    const rule = css.match(/\.settings-key-remove \{([^}]*)\}/);
    assert.ok(rule, "missing .settings-key-remove rule");
    assert.match(rule[1], /align-self: flex-start;/, "content-width, not stretched by the flex column");
    assert.match(rule[1], /background: transparent;/);
    assert.match(rule[1], /border: 1px solid var\(--border\);/, "quiet outline, not a danger-filled control");
    assert.match(rule[1], /color: var\(--danger\);/);
    assert.match(rule[1], /font-weight: 400;/, "normal weight, never the 700 primary label");
    assert.match(rule[1], /min-height: 44px;/, "touch target stays tappable");
    const hover = css.match(/\.settings-key-remove:hover:not\(:disabled\) \{([^}]*)\}/);
    assert.ok(hover, "missing .settings-key-remove hover rule");
    assert.match(
      hover[1],
      /background: transparent;/,
      "hover keeps the transparent outline, never the global accent fill",
    );
    assert.match(hover[1], /border-color: var\(--danger\);/, "hover surfaces the danger border");
  });
});

await server.close();