import assert from "node:assert/strict";
import { describe, it } from "node:test";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { createServer } from "vite";

const server = await createServer({
  configFile: false,
  logLevel: "silent",
  server: { middlewareMode: true },
  appType: "custom",
  plugins: [react()],
});

const { default: AccountPanel } = await server.ssrLoadModule(
  "/src/components/AccountPanel.tsx",
);

function render(props = {}) {
  return renderToString(
    createElement(AccountPanel, {
      username: "aria",
      onSignOut: () => {},
      ...props,
    }),
  );
}

// Collect every React element in a rendered tree (the component's returned
// element tree) so tests can reach props without a DOM or test renderer.
function elements(node, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) elements(child, out);
    return out;
  }
  if (
    node !== null &&
    typeof node === "object" &&
    node.type !== undefined &&
    node.props !== null &&
    typeof node.props === "object"
  ) {
    out.push(node);
    elements(node.props.children, out);
  }
  return out;
}

describe("AccountPanel SSR render", () => {
  it("renders the Account heading, the signed-in username and a sign-out button", () => {
    const html = render({ username: "aria_the_1" });
    assert.match(html, /<h2[^>]*>\s*Account\s*<\/h2>/);
    assert.match(html, /aria_the_1/);
    assert.match(
      html,
      /<button[^>]*type="button"[^>]*>[\s\S]*?Sign out[\s\S]*?<\/button>/,
    );
  });

  it("explains this is the current account", () => {
    const html = render();
    assert.match(html, /current account/i);
  });

  it("renders the username exactly as text, never as HTML", () => {
    const html = render({ username: '<script>alert("x")</script>' });
    assert.doesNotMatch(html, /<script/i);
    assert.match(html, /&lt;script&gt;/);
    assert.match(html, /&lt;\/script&gt;/);
  });

  it("offers no edit, export, profile or password-reset controls", () => {
    const html = render();
    assert.doesNotMatch(html, /password|profile|export|edit/i);
    assert.doesNotMatch(html, /<input|<form|<select|<textarea/i);
  });

  it("uses the account page/identity/signout classes", () => {
    const html = render();
    assert.match(html, /class="account-page"/);
    assert.match(html, /class="account-identity"/);
    assert.match(html, /account-signout/);
  });
});

describe("AccountPanel sign-out behavior", () => {
  it("Sign out invokes the supplied handler exactly once", () => {
    let calls = 0;
    const tree = AccountPanel({
      username: "aria",
      onSignOut: () => {
        calls += 1;
      },
    });
    const buttons = elements(tree).filter((el) => el.type === "button");
    assert.equal(buttons.length, 1, "exactly one button (the sign-out)");
    const button = buttons[0];
    assert.equal(typeof button.props.onClick, "function");
    button.props.onClick({});
    assert.equal(calls, 1, "handler invoked exactly once per click");
  });

  it("renders the username from props only: no state, no fetch side effects", () => {
    // A second render with the same props is identical: nothing persisted,
    // nothing fetched, nothing remembered between renders.
    assert.equal(
      render({ username: "aria" }),
      render({ username: "aria" }),
    );
  });
});

await server.close();
