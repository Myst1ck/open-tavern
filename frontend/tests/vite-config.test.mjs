import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath, URL } from "node:url";
import { loadConfigFromFile } from "vite";

// Host policy for dev + preview: the machine's specific Tailscale FQDN (the
// one tailscale serve proxies to), plus the retained short aliases. An
// unrelated *.ts.net hostname must NOT be admitted — no broad suffix.
const REQUESTED_FQDN = "muninn.tail7c13f3.ts.net";
const SHORT_ALIASES = ["brain", "muninn"];
const UNRELATED_HOSTS = [
  "huginn.tail7c13f3.ts.net",
  "evil.ts.net",
  "ts.net",
];

// Mirrors Vite's allowedHosts matching: an entry matches exactly, or a
// dot-prefixed entry matches the domain it prefixes and its subdomains.
function hostAllowed(entries, host) {
  return entries.some(
    (entry) =>
      entry === host ||
      (entry.startsWith(".") &&
        (host === entry.slice(1) || host.endsWith(entry))),
  );
}

const configFile = fileURLToPath(new URL("../vite.config.ts", import.meta.url));
const loaded = await loadConfigFromFile(
  { command: "serve", mode: "development" },
  configFile,
  undefined,
  "silent",
);
assert.ok(loaded, "vite.config.ts must load");
const { config } = loaded;

async function loadConfigWithBase(base) {
  const previous = globalThis.process.env.VITE_BASE;
  globalThis.process.env.VITE_BASE = base;
  try {
    const result = await loadConfigFromFile(
      { command: "serve", mode: "development" },
      configFile,
      undefined,
      "silent",
    );
    assert.ok(result, `vite.config.ts must load with VITE_BASE=${base}`);
    return result.config;
  } finally {
    if (previous === undefined) {
      delete globalThis.process.env.VITE_BASE;
    } else {
      globalThis.process.env.VITE_BASE = previous;
    }
  }
}

for (const [name, hosts] of [
  ["server", config.server.allowedHosts],
  ["preview", config.preview.allowedHosts],
]) {
  test(`${name}: admits the requested FQDN exactly`, () => {
    assert.ok(
      hosts.includes(REQUESTED_FQDN),
      `expected exact entry ${REQUESTED_FQDN} in ${JSON.stringify(hosts)}`,
    );
  });

  test(`${name}: retains short aliases`, () => {
    for (const alias of SHORT_ALIASES) {
      assert.ok(
        hosts.includes(alias),
        `expected alias ${alias} in ${JSON.stringify(hosts)}`,
      );
    }
  });

  test(`${name}: rejects unrelated tailscale hostnames`, () => {
    for (const host of UNRELATED_HOSTS) {
      assert.ok(
        !hostAllowed(hosts, host),
        `${host} must be rejected; allowedHosts=${JSON.stringify(hosts)}`,
      );
    }
  });
}

// The static PWA manifest paints the splash before any theme bootstrap runs;
// it must match the default dark palette that index.html's theme-color meta
// and theme.ts resolve to (#0f1115), not a one-off brown.
const viteSource = await readFile(
  fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
  "utf8",
);

test("PWA manifest colors match the default dark palette", () => {
  assert.match(viteSource, /theme_color:\s*"#0f1115"/);
  assert.match(viteSource, /background_color:\s*"#0f1115"/);
});

test("subpath proxy entries and manifest follow VITE_BASE", async () => {
  const openTavern = await loadConfigWithBase("/open-tavern/");

  assert.equal(openTavern.base, "/open-tavern/");
  for (const proxy of [openTavern.server.proxy, openTavern.preview.proxy]) {
    assert.ok(proxy["/open-tavern/sessions"], "missing /open-tavern/sessions");
    assert.ok(proxy["/open-tavern/world"], "missing /open-tavern/world");
    assert.ok(proxy["/open-tavern/images"], "missing /open-tavern/images");
    assert.equal(
      proxy["/open-tavern/sessions"].rewrite("/open-tavern/sessions/s1/actions"),
      "/sessions/s1/actions",
    );
    assert.equal(
      proxy["/open-tavern/world"].rewrite("/open-tavern/world/generate"),
      "/world/generate",
    );
    assert.equal(
      proxy["/open-tavern/images"].rewrite("/open-tavern/images/generate"),
      "/images/generate",
    );
  }

  assert.match(viteSource, /start_url:\s*base/);
  assert.match(viteSource, /scope:\s*base/);
});

test("subpath proxy rewrites bases containing regex metacharacters literally", async () => {
  const loadedBase = await loadConfigWithBase("/open+tavern/");
  for (const proxy of [loadedBase.server.proxy, loadedBase.preview.proxy]) {
    assert.equal(
      proxy["/open+tavern/sessions"].rewrite("/open+tavern/sessions/s1"),
      "/sessions/s1",
    );
  }
});

test("root and /tavern/ proxy contracts remain available", async () => {
  for (const base of ["/", "/tavern/"]) {
    const loadedBase = await loadConfigWithBase(base);
    for (const proxy of [
      loadedBase.server.proxy,
      loadedBase.preview.proxy,
    ]) {
      assert.ok(proxy["/sessions"], `missing /sessions for ${base}`);
      assert.ok(proxy["/world"], `missing /world for ${base}`);
      assert.ok(proxy["/images"], `missing /images for ${base}`);
    }

    if (base === "/tavern/") {
      for (const proxy of [
        loadedBase.server.proxy,
        loadedBase.preview.proxy,
      ]) {
        assert.ok(proxy["/tavern/sessions"], "missing /tavern/sessions");
        assert.ok(proxy["/tavern/world"], "missing /tavern/world");
        assert.ok(proxy["/tavern/images"], "missing /tavern/images");
      }
    }
  }
});
