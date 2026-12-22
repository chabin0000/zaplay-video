import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { preview } from "vite";
import { createLocalMedia } from "./local-media.mjs";
import { connectGasRelay } from "./relay-connector.mjs";
import { readFile } from "node:fs/promises";
import { createHomeLoader } from "../src/recommendations.js";
import { createSharedHome } from "./shared-home.mjs";

const run = promisify(execFile);
const host = "127.0.0.1";
const port = 4173;
const pageSize = 20;
const maxResults = 100;
let activeSearches = 0;
let recommendationSearch = Promise.resolve();
let remoteConnected = false;
const liveQueries = ["한국 뉴스", "게임", "음악 라디오", "스포츠"];
let liveFeed = { items: [], time: 0 };
let liveFeedRequest;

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
const getHomePage = createSharedHome({ load: createHomeLoader((query, start) => {
  const result = recommendationSearch.then(() => findVideos(query, start, AbortSignal.timeout(9000)));
  recommendationSearch = result.catch(() => {});
  return result;
}) });

async function warmHome() {
  void getLiveFeed().catch(() => {});
  try {
    const page = await getHomePage();
    await getHomePage(page.nextPage, page.feedId);
  } catch {
    console.warn("Shared home recommendations could not be refreshed.");
  }
}

function getLiveFeed() {
  if (Date.now() - liveFeed.time < 3 * 60_000) return Promise.resolve(liveFeed.items);
  liveFeedRequest ??= (async () => {
    const groups = [];
    let succeeded = 0;
    for (let i = 0; i < liveQueries.length; i += 2) {
      const results = await Promise.allSettled(liveQueries.slice(i, i + 2).map((query) =>
        findVideos(query, 0, AbortSignal.timeout(7500), { liveOnly: true, size: 8 })));
      for (const result of results) {
        if (result.status !== "fulfilled") continue;
        succeeded++;
        groups.push(result.value.items);
      }
    }
    if (!succeeded) {
      if (Date.now() - liveFeed.time < 10 * 60_000) return liveFeed.items;
      throw new Error("Live feed unavailable");
    }
    const unique = new Map();
    for (let i = 0; i < 8; i++) {
      for (const group of groups) {
        if (group[i]) unique.set(group[i].videoId, group[i]);
      }
    }
    liveFeed = { items: [...unique.values()].slice(0, 24), time: Date.now() };
    return liveFeed.items;
  })().finally(() => { liveFeedRequest = null; });
  return liveFeedRequest;
}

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
  if (url.pathname === "/api/home") {
    if (request.method !== "GET") return fail(response, 405, "METHOD_NOT_ALLOWED");
    if (url.searchParams.get("live") === "1") {
      try {
        const items = await getLiveFeed();
        if (!response.destroyed) return send(response, 200, { items });
      } catch {
        if (!response.destroyed) return fail(response, 502, "LIVE_FEED_UNAVAILABLE");
      }
      return;
    }
    const page = url.searchParams.get("page") ?? "0";
    const feedId = url.searchParams.get("feed") ?? "";
    if (!/^(?:0|[1-9]\d?)$/.test(page) || (feedId && !/^\d{13}$/.test(feedId))) {
      return fail(response, 400, "INVALID_HOME_PAGE");
    }
    try {
      const [data, live] = await Promise.all([getHomePage(Number(page), feedId),
        page === "0" ? getLiveFeed().catch(() => []) : []]);
      if (response.destroyed) return;
      if (!data) return fail(response, 400, "INVALID_HOME_PAGE");
      if (!data.expired && live.length) {
        const featured = live.slice(0, 3);
        const ids = new Set(featured.map((item) => item.videoId));
        const items = data.items.filter((item) => !ids.has(item.videoId));
        const total = data.items.length;
        featured.forEach((item, index) => items.splice(3 + index * 8, 0, item));
        return send(response, 200, { ...data, items: items.slice(0, Math.max(total, featured.length)) });
      }
      return send(response, 200, data);
    } catch {
      if (!response.destroyed) return fail(response, 502, "HOME_UNAVAILABLE");
      return;
    }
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
  const liveOnly = url.searchParams.get("live") === "1";
  const pageToken = url.searchParams.get("pageToken");
  const start = pageToken === null ? 0 : Number(pageToken);
  if (!query || query.length > 100) return fail(response, 400, "INVALID_QUERY");
  if (!Number.isInteger(start) || start < 0 || start >= maxResults || start % pageSize !== 0 ||
      (pageToken !== null && pageToken !== String(start))) {
    return fail(response, 400, "INVALID_PAGE_TOKEN");
  }
  if (activeSearches >= 2) return fail(response, 503, "SEARCH_BUSY");

  const controller = new AbortController();
  response.once("close", () => controller.abort());
  activeSearches++;
  try {
    send(response, 200, await findVideos(query, start, controller.signal, { liveOnly }));
  } catch (error) {
    if (!controller.signal.aborted) {
      console.error(`Search failed (${error.code ?? error.name}).`);
      fail(response, 502, "SEARCH_UNAVAILABLE");
    }
  } finally {
    activeSearches--;
  }
}

async function findVideos(query, start, signal, { liveOnly = false, size = pageSize } = {}) {
  const end = start + size;
  const searchLimit = Math.min(end + 1, maxResults);
  const searchQuery = liveOnly
    ? `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgJAAQ%253D%253D`
    : `ytsearch${searchLimit}:${query}`;
  const { stdout } = await run("yt-dlp", [
    "--ignore-config", "--flat-playlist", "--skip-download", "--no-warnings",
    "--socket-timeout", "7", "--extractor-retries", "0", "--retries", "0",
    "--playlist-items", `${start + 1}:${searchLimit}`, "--dump-json", "--",
    searchQuery,
  ], { windowsHide: true, timeout: 20000, maxBuffer: 2 * 1024 * 1024, signal });
  const entries = stdout.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  const items = entries.slice(0, size)
    .filter((entry) => typeof entry.id === "string" && /^[\w-]{11}$/.test(entry.id) &&
      (!liveOnly || entry.live_status === "is_live" || entry.is_live === true))
    .map((entry) => ({
      videoId: entry.id,
      title: entry.title ?? "",
      channelTitle: entry.channel ?? entry.uploader ?? "",
      durationSeconds: Number.isFinite(entry.duration) ? entry.duration : null,
      liveStatus: entry.live_status === "is_live" || entry.is_live === true ? "live" : entry.live_status === "is_upcoming" ? "upcoming" : undefined,
      viewCount: Number.isFinite(entry.view_count) ? entry.view_count : null,
      publishedAt: Number.isFinite(entry.timestamp) ? new Date(entry.timestamp * 1000).toISOString() : "",
      thumbnail: `https://i.ytimg.com/vi/${entry.id}/mqdefault.jpg`,
      youtubeUrl: `https://www.youtube.com/watch?v=${entry.id}`,
    }));
  return { items, nextPageToken: entries.length > size ? String(end) : null };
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
void warmHome();
setInterval(warmHome, 5 * 60 * 1000).unref();
const bridge = await readFile(new URL("../.runtime/gas-bridge.json", import.meta.url), "utf8")
  .then(JSON.parse).catch((error) => { if (error.code !== "ENOENT") throw error; });
if (bridge?.url) connectGasRelay({ ...bridge, localPort: port, onStatus(connected) {
  remoteConnected = connected;
  console.log(connected ? "Apps Script relay connected." : "Apps Script relay disconnected. Reconnecting.");
} });
