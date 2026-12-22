import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { PassThrough } from "node:stream";
import test from "node:test";
import worker, { MediaRelay } from "../relay/worker.mjs";
import { mediaScope, mediaWindow } from "../relay/protocol.mjs";
import { createPlaybackSession } from "../src/playback-session.js";
import { serveHls } from "../scripts/hls-media.mjs";

test("relay requests a bounded window and preserves media byte order", async () => {
  const requests = [];
  let chunks = 0;
  let relay;
  const socket = { readyState: 1, send(raw) {
    const { op, id, credits } = JSON.parse(raw);
    if (op === "request") relay.webSocketMessage(socket, JSON.stringify({ op: "head", id, status: 206, window: mediaWindow }));
    if (op === "next") {
      requests.push(credits);
      queueMicrotask(() => {
        for (let i = 0; i < credits; i++) {
          if (chunks === 30) {
            relay.webSocketMessage(socket, JSON.stringify({ op: "end", id }));
            break;
          }
          relay.webSocketMessage(socket, Buffer.concat([Buffer.from(id), Buffer.of(chunks++)]));
        }
      });
    }
  } };
  relay = new MediaRelay({ getWebSockets: () => [socket] });
  const response = await relay.fetch(new Request("https://relay.example/api/media/track/abcdefghijk/video-136"));
  assert.equal(response.status, 206);
  assert.equal(requests[0], mediaWindow);
  assert.ok(requests.every((count) => count >= 1 && count <= mediaWindow));
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], Array.from({ length: 30 }, (_, i) => i));
});

test("a playlist grant also allows its own segments and rejects a different video", async () => {
  const master = "/api/media/hls/abcdefghijk/234/master.m3u8";
  const secret = "a".repeat(64);
  const expiry = Date.now() + 60_000;
  const token = createHmac("sha256", secret).update(`${mediaScope(master)}:${expiry}`).digest("hex");
  const request = (path) => new Request(`https://relay.example${path}?expires=${expiry}&token=${token}`);
  const env = { RELAY_SECRET: secret, MEDIA: { getByName: () => ({ fetch: () => new Response(null, { status: 200 }) }) } };
  assert.equal((await worker.fetch(request(master), env)).status, 200);
  assert.equal((await worker.fetch(request("/api/media/hls/abcdefghijk/234/r-232-10.ts"), env)).status, 200);
  assert.equal((await worker.fetch(request("/api/media/hls/Zbcdefghijk/234/r-232-10.ts"), env)).status, 403);
});

test("a rolling live playlist keeps older segment URLs stable and uses its own relay grant", async (t) => {
  const origin = "https://r1.googlevideo.com";
  const format = { format_id: "94", url: origin + "/index.m3u8" };
  const source = { liveVariants: [format], livePlaylists: new Map() };
  let start = 3252520;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.pathname !== "/index.m3u8") return new Response(url.pathname);
    const response = new Response(`#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXT-X-MEDIA-SEQUENCE:${start}\n#EXTINF:5,\nseg-${start}\n#EXTINF:5,\nseg-${start + 1}\n`);
    Object.defineProperty(response, "url", { value: url.href });
    return response;
  });
  const directory = "/api/media/hls/abcdefghijk/live";
  const expiry = Date.now() + 60_000;
  const secret = "a".repeat(64);
  const token = createHmac("sha256", secret).update(`${directory}:${expiry}`).digest("hex");
  const suffix = `?expires=${expiry}&token=${token}`;
  const read = async (file) => {
    const chunks = [];
    const response = new PassThrough();
    response.on("data", (chunk) => chunks.push(chunk));
    response.writeHead = (status) => {
      assert.equal(status, 200);
      return response;
    };
    const url = new URL(`http://localhost${directory}/${file}${suffix}`);
    await serveHls({ method: "GET", headers: {} }, response, url, async () => source);
    return Buffer.concat(chunks).toString();
  };
  const first = await read("r-94.m3u8");
  assert.ok(first.includes("r-94-3252521.ts" + suffix));
  start++;
  source.livePlaylists.get("94").current.until = 0;
  const next = await read("r-94.m3u8");
  assert.ok(next.includes("r-94-3252521.ts" + suffix));
  assert.ok(next.includes("r-94-3252522.ts" + suffix));
  assert.ok(!next.includes("3252520"));
  assert.equal(await read("r-94-3252520.ts"), "/seg-3252520");
  const env = { RELAY_SECRET: secret, MEDIA: { getByName: () => ({ fetch: () => new Response(null, { status: 200 }) }) } };
  const request = (path) => new Request(`https://relay.example${path}${suffix}`);
  assert.equal((await worker.fetch(request(`${directory}/r-94-3252521.ts`), env)).status, 200);
  assert.equal((await worker.fetch(request("/api/media/hls/abcdefghijk/94/r-94-3252521.ts"), env)).status, 403);
});

test("a failed split stream switches source at the last playback position", async () => {
  const updates = [];
  const id = "abcdefghijk";
  const session = createPlaybackSession({
    player: { openRemote() {}, updatePreparation() {}, updateRemoteReady: (state) => updates.push(state) },
    async prepare(videoId, options) {
      assert.equal(videoId, id);
      return options.fallback === "compatible" ? { mediaId: id, streamUrl: "/muxed" }
        : { mediaId: id, streamUrl: "/video", audioUrl: "/audio" };
    },
    getUrl: (state) => state.streamUrl,
    loadRelated: async () => [],
  });
  await session.play({ videoId: id });
  await session.recover({ streamUrl: "/video", position: 27, autoplay: true });
  await session.recover({ streamUrl: "/video", position: 28, autoplay: true });
  assert.equal(updates.length, 2);
  assert.equal(updates[1].streamUrl, "/muxed");
  assert.deepEqual(updates[1].resume, { position: 27, autoplay: true });
});
