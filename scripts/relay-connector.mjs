import { connectorPath, maxChunk, maxRequests, requestKind, responseHeaders } from "../relay/protocol.mjs";

export function connectGasRelay({ url, secret, localPort, onStatus }) {
  const destination = new URL(connectorPath, url);
  if (destination.protocol !== "https:" || !/^[a-f0-9]{64}$/.test(secret)) throw new Error("Invalid relay configuration.");
  destination.protocol = "wss:";
  const origin = new URL(`http://127.0.0.1:${localPort}`);
  let retry = 1000;

  function connect() {
    const socket = new WebSocket(destination, ["zaplay-video", `token-${secret}`]);
    const active = new Map();
    const send = (value) => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value)); };
    const handshake = setTimeout(() => socket.close(), 15_000);
    let heartbeat;
    let lastPong;
    const cancel = (id) => {
      const task = active.get(id);
      if (task) { active.delete(id); task.abort.abort(); }
    };
    socket.addEventListener("open", () => {
      clearTimeout(handshake);
      retry = 1000;
      onStatus(true);
      lastPong = Date.now();
      heartbeat = setInterval(() => {
        if (socket.readyState !== WebSocket.OPEN || Date.now() - lastPong > 60_000) socket.close();
        else socket.send("ping");
      }, 20_000);
    });
    socket.addEventListener("message", ({ data }) => {
      if (data === "pong") { lastPong = Date.now(); return; }
      let message;
      try { message = JSON.parse(data); } catch { return; }
      if (!/^[a-f0-9-]{36}$/.test(message?.id || "")) return;
      if (message.op === "request") void openRequest(message);
      else if (message.op === "next") void nextChunk(message.id);
      else if (message.op === "cancel") cancel(message.id);
    });
    socket.addEventListener("error", (event) => {
      const message = String(event.error?.message || "WebSocket connection failed").replaceAll(secret, "[redacted]");
      console.error(`Apps Script relay: ${message}`);
    });
    socket.addEventListener("close", ({ code }) => {
      clearTimeout(handshake);
      clearInterval(heartbeat);
      for (const id of active.keys()) cancel(id);
      onStatus(false);
      console.log(`Apps Script relay closed (${code}).`);
      setTimeout(connect, retry);
      retry = Math.min(30_000, retry * 2);
    }, { once: true });

    async function openRequest({ id, method, path, range, body }) {
      if (active.size >= maxRequests || active.has(id) || typeof path !== "string" || !path.startsWith("/api/") || path.length > 1500) {
        send({ op: "error", id }); return;
      }
      const address = new URL(path, origin);
      const kind = requestKind(method, address.pathname);
      if (address.origin !== origin.origin || !kind || method === "OPTIONS" || (kind === "media" && address.search)) {
        send({ op: "error", id }); return;
      }
      const headers = {};
      if (typeof range === "string" && /^bytes=(?:\d{1,16}-\d{0,16}|-\d{1,16})$/.test(range)) headers.Range = range;
      if (method === "POST") {
        if (typeof body !== "string" || body.length > 4096) { send({ op: "error", id }); return; }
        headers["Content-Type"] = "application/json";
      }
      const task = { abort: new AbortController(), reading: false };
      active.set(id, task);
      try {
        const response = await fetch(address, { method, headers, body: method === "POST" ? body : undefined,
          redirect: "error", signal: AbortSignal.any([task.abort.signal, AbortSignal.timeout(2 * 3600_000)]) });
        if (task.abort.signal.aborted || socket.readyState !== WebSocket.OPEN) return;
        task.reader = response.body?.getReader();
        send({ op: "head", id, status: response.status, headers: responseHeaders(response.headers) });
        if (!task.reader) { active.delete(id); send({ op: "end", id }); }
      } catch {
        if (!task.abort.signal.aborted) send({ op: "error", id });
        cancel(id);
      }
    }

    async function nextChunk(id) {
      const task = active.get(id);
      if (!task?.reader || task.reading) return;
      task.reading = true;
      try {
        if (!task.bytes?.length) {
          const { done, value } = await task.reader.read();
          if (task.abort.signal.aborted) return;
          if (done) { active.delete(id); send({ op: "end", id }); return; }
          task.bytes = value;
        }
        const length = Math.min(task.bytes.length, maxChunk);
        const packet = Buffer.allocUnsafe(36 + length);
        packet.write(id, 0, 36, "ascii");
        packet.set(task.bytes.subarray(0, length), 36);
        task.bytes = task.bytes.subarray(length);
        if (socket.readyState === WebSocket.OPEN) socket.send(packet);
      } catch {
        if (!task.abort.signal.aborted) send({ op: "error", id });
        cancel(id);
      } finally { task.reading = false; }
    }
  }
  connect();
}
