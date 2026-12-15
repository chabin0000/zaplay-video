import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { authorizedMediaUrl } from "./local-media.mjs";

export async function startGasBridge({ secret, localPort, bridgePort }) {
  if (!/^[a-f0-9]{64}$/.test(secret)) throw new Error("Invalid GAS bridge secret.");
  const authorization = Buffer.from(`Bearer ${secret}`);
  const origin = `http://127.0.0.1:${localPort}`;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, origin);
      const path = url.pathname;
      const method = req.method;
      const stream = /^\/api\/media\/(?:track\/[A-Za-z0-9_-]{11}\/(?:video|audio)|(?:stream|download)\/[a-f0-9-]{36})$/.test(path);
      const command = (method === "GET" && /^\/api\/(?:search|health|media\/(?:status\/[a-f0-9-]{36}|metadata\/[A-Za-z0-9_-]{11}))$/.test(path)) ||
        (method === "POST" && path === "/api/media/prepare");
      const supplied = Buffer.from(req.headers.authorization || "");
      const trusted = supplied.length === authorization.length && timingSafeEqual(supplied, authorization);
      const signed = stream && authorizedMediaUrl(url, secret);
      if (signed && method === "OPTIONS") {
        res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, HEAD", "Access-Control-Allow-Headers": "Range" }).end();
        return;
      }
      if (!(command && trusted) && !(signed && ["GET", "HEAD"].includes(method))) {
        res.writeHead(403).end();
        return;
      }
      const controller = new AbortController();
      res.once("close", () => controller.abort());
      const headers = {};
      if (req.headers.range) headers.Range = req.headers.range;
      let body;
      if (method === "POST") {
        headers["Content-Type"] = "application/json";
        body = "";
        for await (const chunk of req) {
          body += chunk.toString();
          if (body.length > 4096) { res.writeHead(413).end(); return; }
        }
      }
      const upstream = await fetch(`${origin}${path}${command ? url.search : ""}`, { method, headers, body, signal: controller.signal });
      const outgoing = { "Cache-Control": "private, no-store" };
      if (signed) Object.assign(outgoing, { "Access-Control-Allow-Origin": "*", "Access-Control-Expose-Headers": "Accept-Ranges, Content-Range, Content-Disposition" });
      for (const key of ["content-type", "content-length", "content-range", "content-disposition", "accept-ranges"]) {
        if (upstream.headers.has(key)) outgoing[key] = upstream.headers.get(key);
      }
      res.writeHead(upstream.status, outgoing);
      if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res);
      else res.end();
    } catch {
      if (!res.headersSent && !res.destroyed) res.writeHead(502).end();
      else res.destroy();
    }
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(bridgePort, "127.0.0.1", resolve));
}
