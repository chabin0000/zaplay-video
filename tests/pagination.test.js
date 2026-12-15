import test from "node:test";
import assert from "node:assert/strict";

import { createSearchController } from "../src/search-ui.js";
import worker from "../worker/src/index.js";

class FakeElement {
  constructor(tag = "div") {
    this.tag = tag;
    this.listeners = new Map();
    this.children = [];
    this.dataset = {};
    this.attributes = new Map();
    this.hidden = false;
    this.value = "";
    this.disabled = false;
    this.textContent = "";
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type, listener) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((item) => item !== listener));
  }

  async dispatch(type, event = {}) {
    for (const listener of this.listeners.get(type) ?? []) {
      await listener({ preventDefault() {}, ...event });
    }
  }

  append(...children) {
    this.children.push(...children);
  }

  replaceChildren(...children) {
    this.children = children;
  }

  setAttribute(name, value) {
    this.attributes.set(name, value);
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  focus() {}
  remove() {}
}

test("Worker가 다음 페이지 토큰을 YouTube 요청과 응답에 전달한다", async () => {
  const originalFetch = globalThis.fetch;
  let upstreamUrl = "";
  globalThis.fetch = async (url) => {
    upstreamUrl = String(url);
    return Response.json({ items: [], nextPageToken: "NEXT_PAGE" });
  };

  try {
    const response = await worker.fetch(
      new Request("https://worker.example/api/search?q=robot&pageToken=CURRENT_PAGE"),
      { YOUTUBE_API_KEY: "test-key" },
    );
    const body = await response.json();

    assert.equal(new URL(upstreamUrl).searchParams.get("pageToken"), "CURRENT_PAGE");
    assert.equal(body.nextPageToken, "NEXT_PAGE");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("하단 감지 시 다음 검색 결과를 기존 목록 뒤에 추가한다", async () => {
  const originalDocument = globalThis.document;
  const originalObserver = globalThis.IntersectionObserver;
  const originalFetch = globalThis.fetch;
  let observerCallback;
  const requestedUrls = [];

  globalThis.document = { createElement: (tag) => new FakeElement(tag) };
  globalThis.IntersectionObserver = class {
    constructor(callback) {
      observerCallback = callback;
    }
    observe() {}
    disconnect() {}
  };
  globalThis.fetch = async (url) => {
    requestedUrls.push(String(url));
    const secondPage = requestedUrls.length === 2;
    return Response.json({
      items: secondPage
        ? [
            { videoId: "video-1", title: "Duplicate", youtubeUrl: "https://www.youtube.com/watch?v=video-1" },
            { videoId: "video-2", title: "Second", youtubeUrl: "https://www.youtube.com/watch?v=video-2" },
          ]
        : [{ videoId: "video-1", title: "First", youtubeUrl: "https://www.youtube.com/watch?v=video-1" }],
      nextPageToken: secondPage ? null : "NEXT_PAGE",
    });
  };

  const form = new FakeElement("form");
  const input = new FakeElement("input");
  const results = new FakeElement("div");
  const sentinel = new FakeElement("div");
  input.value = "robot";

  try {
    createSearchController({
      form,
      input,
      button: new FakeElement("button"),
      hint: new FakeElement("p"),
      status: new FakeElement("div"),
      results,
      sentinel,
    });

    await form.dispatch("submit");
    assert.equal(results.children.length, 1);

    observerCallback([{ isIntersecting: true }]);
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(requestedUrls.length, 2);
    assert.equal(new URL(requestedUrls[1], "http://127.0.0.1:4173").searchParams.get("pageToken"), "NEXT_PAGE");
    assert.equal(results.children.length, 2);
  } finally {
    globalThis.document = originalDocument;
    globalThis.IntersectionObserver = originalObserver;
    globalThis.fetch = originalFetch;
  }
});
