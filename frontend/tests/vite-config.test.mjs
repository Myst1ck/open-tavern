import assert from "node:assert/strict";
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