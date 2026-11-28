import assert from "node:assert/strict";
import { Blob } from "node:buffer";
import { URL } from "node:url";
import { beforeEach, describe, it } from "node:test";

const created = [];
const revoked = [];
URL.createObjectURL = () => {
  const url = `blob:mock-${created.length}`;
  created.push(url);
  return url;
};
URL.revokeObjectURL = (url) => { revoked.push(url); };

const { RequestLifecycle } = await import("../src/request-lifecycle.ts");

beforeEach(() => {
  created.length = 0;
  revoked.length = 0;
});

describe("RequestLifecycle", () => {
  it("replacing a request aborts the prior one", () => {
    const lifecycle = new RequestLifecycle();
    const first = lifecycle.beginRequest();
    const second = lifecycle.beginRequest();
    assert.equal(first.signal.aborted, true);
    assert.equal(second.signal.aborted, false);
  });

  it("clearing the lifetime aborts the current request and revokes the current URL", () => {
    const lifecycle = new RequestLifecycle();
    const controller = lifecycle.beginRequest();
    const url = URL.createObjectURL(new Blob(["x"]));
    lifecycle.setResultUrl(url);
    lifecycle.clear();
    assert.equal(controller.signal.aborted, true);
    assert.deepEqual(revoked, [url]);
    assert.equal(lifecycle.currentUrl, null);
  });

  it("replacing the result revokes the previous URL", () => {
    const lifecycle = new RequestLifecycle();
    const urlA = URL.createObjectURL(new Blob(["a"]));
    const urlB = URL.createObjectURL(new Blob(["b"]));
    lifecycle.setResultUrl(urlA);
    lifecycle.setResultUrl(urlB);
    assert.deepEqual(revoked, [urlA]);
    assert.equal(lifecycle.currentUrl, urlB);
  });

  it("clear with no URL or request is a no-op", () => {
    const lifecycle = new RequestLifecycle();
    lifecycle.clear();
    assert.deepEqual(revoked, []);
    assert.equal(lifecycle.currentUrl, null);
  });

  it("beginRequest with no prior request does not throw", () => {
    const lifecycle = new RequestLifecycle();
    const controller = lifecycle.beginRequest();
    assert.equal(controller.signal.aborted, false);
  });
});
