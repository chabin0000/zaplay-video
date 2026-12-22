import { connectorPath, hlsPath, maxChunk, maxRequests, mediaScope, mediaWindow, requestKind, responseHeaders } from "./protocol.mjs";

const utf8 = new TextEncoder();
const tokenBytes = (token) => Uint8Array.from(token.match(/../g), (part) => parseInt(part, 16));
const offline = () => Response.json({ error: { code: "SERVER_OFFLINE" } }, { status: 503 });
const bodyless = new Set([204, 205, 304]);

async function equal(left, right) {
  if (!left || left.length !== right.length) return false;
  const key = await crypto.subtle.importKey("raw", utf8.encode(right), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  const expected = await crypto.subtle.sign("HMAC", key, utf8.encode("zaplay-video"));
  const actualKey = await crypto.subtle.importKey("raw", utf8.encode(left), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", actualKey, expected, utf8.encode("zaplay-video"));
}

async function signedMedia(url, secret) {
  const expiry = url.searchParams.get("expires") || "";
  const token = url.searchParams.get("token") || "";
  const remaining = Number(expiry) - Date.now();
  if (!/^\d{13}$/.test(expiry) || remaining < 0 || remaining > 6 * 3600_000 + 30_000 || !/^[a-f0-9]{64}$/.test(token)) return false;
  const key = await crypto.subtle.importKey("raw", utf8.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, tokenBytes(token), utf8.encode(`${mediaScope(url.pathname)}:${expiry}`));
}

export default {
  async fetch(request, env) {
    if (!env.RELAY_SECRET) return offline();
    const url = new URL(request.url);
    const connector = url.pathname === connectorPath && request.headers.get("Upgrade")?.toLowerCase() === "websocket";
    const kind = requestKind(request.method, url.pathname);
    if (!connector && !kind) return new Response(null, { status: 404 });

    const protocols = request.headers.get("Sec-WebSocket-Protocol")?.split(",").map((value) => value.trim());
    const allowed = connector
      ? protocols?.includes("zaplay-video") && await equal(protocols.find((value) => value.startsWith("token-")), `token-${env.RELAY_SECRET}`)
      : kind === "media"
      ? await signedMedia(url, env.RELAY_SECRET)
      : await equal(request.headers.get("Authorization"), `Bearer ${env.RELAY_SECRET}`);
    if (!allowed) return new Response(null, { status: 403 });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: {
      "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, HEAD", "Access-Control-Allow-Headers": "Range",
    } });
    return env.MEDIA.getByName("home-pc").fetch(request);
  },
};

export class MediaRelay {
  requests = new Map();

  constructor(ctx) { this.ctx = ctx; }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === connectorPath) {
      const [client, server] = Object.values(new WebSocketPair());
      for (const old of this.ctx.getWebSockets()) old.close(1000, "Reconnected");
      this.ctx.acceptWebSocket(server);
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
      return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": "zaplay-video" } });
    }
    const socket = this.ctx.getWebSockets().find((candidate) => candidate.readyState === 1);
    if (!socket) return offline();
    if (this.requests.size >= maxRequests) return Response.json({ error: { code: "SERVER_BUSY" } }, { status: 503 });
    const kind = requestKind(request.method, url.pathname);
    if (request.method === "POST" && Number(request.headers.get("Content-Length")) > 4096) return new Response(null, { status: 413 });
    const body = request.method === "POST" ? await request.text() : undefined;
    if (body?.length > 4096) return new Response(null, { status: 413 });

    const id = crypto.randomUUID();
    const ready = Promise.withResolvers();
    const state = { socket, ready, method: request.method, kind, outstanding: 0 };
    this.requests.set(id, state);
    const send = (op) => { if (socket.readyState === 1) socket.send(JSON.stringify({ op, id })); };
    const data = new ReadableStream({
      start: (controller) => { state.controller = controller; },
      pull: () => this.fill(id, state),
      cancel: () => { send("cancel"); this.finish(id); },
    }, { highWaterMark: kind === "media" ? mediaWindow : 1 });
    state.timer = setTimeout(() => { send("cancel"); this.finish(id, new Error("PC response timed out")); }, 45_000);
    try {
      const query = kind === "control" ? url.search : hlsPath.test(url.pathname)
        ? `?expires=${url.searchParams.get("expires")}&token=${url.searchParams.get("token")}` : "";
      socket.send(JSON.stringify({ op: "request", id, method: request.method,
        path: url.pathname + query, range: request.headers.get("Range"), body }));
      const { status, headers } = await ready.promise;
      const noBody = state.method === "HEAD" || bodyless.has(status);
      if (noBody) { send("cancel"); this.finish(id); }
      return new Response(noBody ? null : data, { status, headers });
    } catch { send("cancel"); this.finish(id); return offline(); }
  }

  webSocketMessage(socket, message) {
    if (typeof message !== "string") {
      const bytes = new Uint8Array(message);
      if (bytes.length <= 36 || bytes.length > maxChunk + 36) return;
      const id = new TextDecoder().decode(bytes.subarray(0, 36));
      const state = this.requests.get(id);
      if (state?.socket === socket && state.headers && state.outstanding) {
        state.outstanding--;
        state.controller.enqueue(bytes.subarray(36));
        clearTimeout(state.timer);
        this.fill(id, state);
        if (state.outstanding) this.refresh(id, state);
      }
      return;
    }
    let data;
    try { data = JSON.parse(message); } catch { return; }
    const state = this.requests.get(data.id);
    if (state?.socket !== socket) return;
    if (data.op === "head" && !state.headers && data.status >= 200 && data.status <= 599) {
      const headers = new Headers(responseHeaders(new Headers(data.headers || {})));
      headers.set("Cache-Control", "private, no-store");
      headers.set("X-Content-Type-Options", "nosniff");
      if (state.kind === "media") {
        headers.set("Access-Control-Allow-Origin", "*");
        headers.set("Access-Control-Expose-Headers", "Accept-Ranges, Content-Range, Content-Disposition");
      }
      state.headers = true;
      state.window = Number.isInteger(data.window) && data.window >= 1 ? Math.min(data.window, mediaWindow) : 1;
      clearTimeout(state.timer);
      state.ready.resolve({ status: data.status, headers });
      if (state.method !== "HEAD" && !bodyless.has(data.status)) this.fill(data.id, state);
    } else if (data.op === "end") this.finish(data.id);
    else if (data.op === "error") this.finish(data.id, new Error("PC connection interrupted"));
  }

  fill(id, state) {
    if (!state.headers || !this.requests.has(id) || state.socket.readyState !== 1) return;
    const credits = Math.min(state.window, state.controller.desiredSize) - state.outstanding;
    if (credits <= 0) return;
    state.outstanding += credits;
    state.socket.send(JSON.stringify({ op: "next", id, credits }));
    this.refresh(id, state);
  }

  refresh(id, state) {
    clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      if (state.socket.readyState === 1) state.socket.send(JSON.stringify({ op: "cancel", id }));
      this.finish(id, new Error("PC response timed out"));
    }, 35_000);
  }

  finish(id, error) {
    const state = this.requests.get(id);
    if (!state) return;
    this.requests.delete(id);
    clearTimeout(state.timer);
    if (!state.headers) state.ready.reject(error || new Error("PC response ended without headers"));
    try { if (error) state.controller.error(error); else state.controller.close(); } catch { /* Stream already cancelled. */ }
  }

  webSocketClose(socket) {
    for (const [id, state] of this.requests) if (state.socket === socket) this.finish(id, new Error("PC disconnected"));
  }

  webSocketError(socket) { this.webSocketClose(socket); }
}
