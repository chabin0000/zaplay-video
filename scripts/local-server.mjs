import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { preview } from "vite";
import { createLocalMedia } from "./local-media.mjs";
import { connectGasRelay } from "./relay-connector.mjs";
import { readFile } from "node:fs/promises";

const run = promisify(execFile);
const host = "127.0.0.1";
const port = 4173;
const pageSize = 20;
const maxResults = 100;
let activeSearches = 0;
let remoteConnected = false;

function send(response, status, data) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(data));
}

function fail(response, status, code) {
  send(response, status, { error: { code } });
}

const localMedia = await createLocalMedia({ send, fail });

async function search(request, response, next) {
  const url = new URL(request.url, `http://${host}:${port}`);
  if (url.pathname.startsWith("/api/") && (request.headers["sec-fetch-site"] === "cross-site" ||
    (request.headers.origin && request.headers.origin !== `http://${request.headers.host}`) ||
    ![`${host}:${port}`, `localhost:${port}`].includes(request.headers.host))) {
    return fail(response, 403, "ORIGIN_NOT_ALLOWED");
  }
  if (url.pathname === "/api/health") {
    return send(response, 200, { service: "zaplay-video", pid: process.pid, remoteConnected });
  }
  if (url.pathname.startsWith("/api/media/")) {
    try { return await localMedia(request, response, url); }
    catch (error) {
      console.error(`Media request failed (${error.code ?? error.name}).`);
      if (!response.headersSent && !response.destroyed) return fail(response, 500, "MEDIA_UNAVAILABLE");
      return response.destroy();
    }
  }
  if (url.pathname !== "/api/search") return next();
  if (request.method !== "GET") return fail(response, 405, "METHOD_NOT_ALLOWED");
  if (request.headers["sec-fetch-site"] === "cross-site") {
    return fail(response, 403, "ORIGIN_NOT_ALLOWED");
  }

  const query = url.searchParams.get("q")?.trim() ?? "";
  const pageToken = url.searchParams.get("pageToken");
  const start = pageToken === null ? 0 : Number(pageToken);
  if (!query || query.length > 100) return fail(response, 400, "INVALID_QUERY");
  if (!Number.isInteger(start) || start < 0 || start >= maxResults || start % pageSize !== 0 ||
      (pageToken !== null && pageToken !== String(start))) {
    return fail(response, 400, "INVALID_PAGE_TOKEN");
  }
  if (activeSearches >= 2) return fail(response, 503, "SEARCH_BUSY");

  const end = start + pageSize;
  const searchLimit = Math.min(end + 1, maxResults);
  const controller = new AbortController();
  response.once("close", () => controller.abort());
  activeSearches++;
  try {
    const { stdout } = await run("yt-dlp", [
      "--ignore-config", "--flat-playlist", "--skip-download", "--no-warnings",
      "--socket-timeout", "7", "--extractor-retries", "0", "--retries", "0",
      "--playlist-items", `${start + 1}:${searchLimit}`, "--dump-json", "--",
      `ytsearch${searchLimit}:${query}`,
    ], { windowsHide: true, timeout: 20000, maxBuffer: 2 * 1024 * 1024, signal: controller.signal });
    const entries = stdout.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    const items = entries.slice(0, pageSize)
      .filter((entry) => typeof entry.id === "string" && /^[\w-]{11}$/.test(entry.id))
      .map((entry) => ({
        videoId: entry.id,
        title: entry.title ?? "",
        channelTitle: entry.channel ?? entry.uploader ?? "",
        durationSeconds: Number.isFinite(entry.duration) ? entry.duration : null,
        viewCount: Number.isFinite(entry.view_count) ? entry.view_count : null,
        publishedAt: Number.isFinite(entry.timestamp) ? new Date(entry.timestamp * 1000).toISOString() : "",
        thumbnail: `https://i.ytimg.com/vi/${entry.id}/mqdefault.jpg`,
        youtubeUrl: `https://www.youtube.com/watch?v=${entry.id}`,
      }));
    send(response, 200, { items, nextPageToken: entries.length > pageSize ? String(end) : null });
  } catch (error) {
    if (!controller.signal.aborted) {
      console.error(`Search failed (${error.code ?? error.name}).`);
      fail(response, 502, "SEARCH_UNAVAILABLE");
    }
  } finally {
    activeSearches--;
  }
}

await preview({
  build: { outDir: ".runtime/site" },
  preview: { host, port, strictPort: true, cors: false },
  plugins: [{
    name: "local-video-search",
    configurePreviewServer(server) {
      server.middlewares.use(search);
    },
  }],
});
console.log(`ZAPLAY VIDEO running at http://${host}:${port}/`);
const bridge = await readFile(new URL("../.runtime/gas-bridge.json", import.meta.url), "utf8")
  .then(JSON.parse).catch((error) => { if (error.code !== "ENOENT") throw error; });
if (bridge?.url) connectGasRelay({ ...bridge, localPort: port, onStatus(connected) {
  remoteConnected = connected;
  console.log(connected ? "Apps Script relay connected." : "Apps Script relay disconnected. Reconnecting.");
} });
