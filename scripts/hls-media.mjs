import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fetchTrack, mediaAddress } from "./source-tracks.mjs";
import { hlsPath } from "../relay/protocol.mjs";

const maxPlaylistSize = 1024 * 1024;

async function readPlaylist(format) {
  const upstream = await fetchTrack(format, { signal: AbortSignal.timeout(8000) });
  if (!upstream.ok || Number(upstream.headers.get("content-length")) > maxPlaylistSize) {
    await upstream.body?.cancel();
    throw new Error("Playlist unavailable");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of upstream.body) {
    size += chunk.byteLength;
    if (size > maxPlaylistSize) throw new Error("Playlist too large");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.startsWith("#EXTM3U")) throw new Error("Unsupported playlist");
  return { text, url: upstream.url };
}

function loadPlaylist(source, format) {
  if (!format) return null;
  let pending = source.playlists.get(format.format_id);
  if (!pending) {
    pending = (async () => {
      const { text, url } = await readPlaylist(format);
      if (!text.includes("#EXT-X-ENDLIST")) throw new Error("Unsupported playlist");
      const assets = [];
      function link(value) {
        const address = mediaAddress(URL.parse(value, url)?.href);
        if (!address) throw new Error("Unexpected segment origin");
        assets.push({ url: address.href });
        return assets.length - 1;
      }
      const lines = text.split(/\r?\n/).map((line) => {
        if (line.startsWith("#EXT-X-KEY:") && line !== "#EXT-X-KEY:METHOD=NONE") throw new Error("Unsupported encrypted playlist");
        if (line.startsWith("#EXT-X-MAP:")) {
          return line.replace(/URI="([^"]+)"/, (_, value) => `URI="@${link(value)}@"`);
        }
        if (!line || line.startsWith("#")) return line;
        return `@${link(line)}@`;
      });
      if (!assets.length) throw new Error("Empty playlist");
      return { assets, lines };
    })().catch((error) => { source.playlists.delete(format.format_id); throw error; });
    source.playlists.set(format.format_id, pending);
  }
  return pending;
}

async function usable(source, format) {
  try {
    const { assets } = await loadPlaylist(source, format);
    const response = await fetchTrack(assets[0], { range: "bytes=0-1", signal: AbortSignal.timeout(6500) });
    await response.body?.cancel();
    return response.ok;
  } catch { return false; }
}

export async function prepareHls(source) {
  if (!source.hlsVideo?.length || !source.hlsAudio?.length) return null;
  if (!source.hlsReady) {
    source.hlsReady = (async () => {
      const video = source.hlsVideo.findLast((format) => format.height <= 480) || source.hlsVideo[0];
      const audio = source.hlsAudio.at(-1);
      const [videoReady, audioReady] = await Promise.all([usable(source, video), usable(source, audio)]);
      if (videoReady && audioReady) return audio;
      source.hlsReady = null;
      return null;
    })();
  }
  return source.hlsReady;
}

function livePlaylist(source, format) {
  const id = format.format_id;
  let playlist = source.livePlaylists.get(id);
  if (!playlist) {
    playlist = { assets: new Map(), current: null };
    source.livePlaylists.set(id, playlist);
  }
  if (playlist.current?.format === format && playlist.current.until > Date.now()) return playlist.current.pending;
  const refresh = { format, until: Infinity };
  playlist.current = refresh;
  refresh.pending = (async () => {
    const { text, url } = await readPlaylist(format);
    const first = text.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)\s*$/m);
    let sequence = Number(first?.[1]);
    if (!Number.isSafeInteger(sequence) || !/^#EXTINF:/m.test(text)) throw new Error("Unsupported live playlist");

    const assets = new Map();
    const link = (value, key) => {
      const address = mediaAddress(URL.parse(value, url)?.href);
      if (!address) throw new Error("Unexpected segment origin");
      assets.set(key, { url: address.href });
      return `r-${id}-${key}.ts`;
    };
    const lines = text.split(/\r?\n/).map((line) => {
      if (!line) return line;
      if (!line.startsWith("#")) return link(line, String(sequence++));
      if (line.startsWith("#EXT-X-MAP:")) {
        return line.replace(/URI="([^"]+)"/, (_, value) => `URI="${link(value, `init-${sequence}`)}"`);
      }
      if (line.startsWith("#EXT-X-KEY:") && line !== "#EXT-X-KEY:METHOD=NONE") throw new Error("Unsupported encrypted playlist");
      // The extractor supplies standard media playlists. Ignore optional URL-bearing tags.
      return /URI\s*=/i.test(line) ? "" : line;
    });
    const latest = assets.get(String(sequence - 1));
    if (!latest) throw new Error("Empty live playlist");
    if (playlist.current === refresh) {
      for (const [key, asset] of assets) playlist.assets.set(key, asset);
      while (playlist.assets.size > Math.max(256, assets.size)) playlist.assets.delete(playlist.assets.keys().next().value);
      refresh.until = Date.now() + 1500;
    }
    return { lines, latest };
  })().catch((error) => {
    if (playlist.current === refresh) playlist.current = null;
    throw error;
  });
  return refresh.pending;
}

export async function prepareLive(source) {
  if (!source.liveVariants.length) return false;
  const format = source.liveVariants.findLast((track) => track.height <= 480) || source.liveVariants[0];
  try {
    const { latest } = await livePlaylist(source, format);
    const response = await fetchTrack(latest, { range: "bytes=0-1", signal: AbortSignal.timeout(6500) });
    await response.body?.cancel();
    return response.ok;
  } catch { return false; }
}

async function serveLive(request, response, resolve, pending, source, id, file, suffix, send, signal) {
  if (!source.liveVariants?.length) return response.writeHead(404).end();
  if (file === "master.m3u8") {
    const lines = ["#EXTM3U", "#EXT-X-VERSION:3"];
    for (const track of source.liveVariants) {
      const bandwidth = Math.round((track.tbr || 2200) * 1100);
      lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},RESOLUTION=${track.width}x${track.height},CODECS="${track.vcodec},${track.acodec}"`,
        `r-${track.format_id}.m3u8${suffix}`);
    }
    return send(lines.join("\n") + "\n");
  }
  const [, formatId, key] = /^r-([0-9]{1,5})(?:-((?:init-)?[0-9]{1,16}))?\.(?:m3u8|ts)$/.exec(file);
  const find = (entry) => entry.liveVariants?.find((format) => format.format_id === formatId);
  const format = find(source);
  if (!format) return response.writeHead(404).end();
  if (key !== undefined) {
    const asset = source.livePlaylists.get(formatId)?.assets.get(key);
    if (!asset) return response.writeHead(404).end();
    const upstream = await fetchTrack(asset, { method: request.method, range: request.headers.range, signal }).catch(() => null);
    if (!signal.aborted) return sendSegment(response, upstream);
    return;
  }
  let playlist;
  try { playlist = await livePlaylist(source, format); }
  catch {
    if (signal.aborted) return;
    const refreshed = await resolve(id, pending);
    const replacement = find(refreshed);
    if (replacement) playlist = await livePlaylist(refreshed, replacement).catch(() => null);
  }
  if (signal.aborted) return;
  if (!playlist) return response.writeHead(502).end();
  return send(playlist.lines.map((line) => line.replace(/r-\d+-(?:init-)?\d+\.ts/g, (asset) => asset + suffix)).join("\n"));
}

export async function serveHls(request, response, url, resolve) {
  const [, id, audioId, file] = hlsPath.exec(url.pathname);
  const controller = new AbortController();
  response.once("close", () => controller.abort());
  let pending = resolve(id);
  let source = await pending;
  const suffix = /^\?expires=\d{13}&token=[a-f0-9]{64}$/.test(url.search) ? url.search : "";
  const headers = { "Cache-Control": "private, no-store", "Content-Type": "application/vnd.apple.mpegurl" };
  const send = (body) => response.writeHead(200, { ...headers, "Content-Length": Buffer.byteLength(body) }).end(request.method === "HEAD" ? undefined : body);
  if (controller.signal.aborted) return;
  if (audioId === "live") return serveLive(request, response, resolve, pending, source, id, file, suffix, send, controller.signal);
  const audio = source.hlsAudio?.find((f) => f.format_id === audioId);
  if (!audio) return response.writeHead(404).end();
  if (file === "master.m3u8") {
    const lines = ["#EXTM3U", "#EXT-X-VERSION:3", `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,URI="r-${audioId}.m3u8${suffix}"`];
    for (const track of source.hlsVideo) {
      const bandwidth = Math.round((track.tbr || 2200) * 1250 + 144_000);
      lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},RESOLUTION=${track.width}x${track.height},CODECS="${track.vcodec},mp4a.40.2",AUDIO="audio"`, `r-${track.format_id}.m3u8${suffix}`);
    }
    return send(lines.join("\n") + "\n");
  }
  const parsed = /^r-([0-9]{1,5})(?:-([0-9]{1,6}))?\.(?:m3u8|ts)$/.exec(file);
  if (!parsed) return response.writeHead(404).end();
  const [, formatId, index] = parsed;
  const find = (entry) => entry.hlsVideo?.find((f) => f.format_id === formatId) ||
    (formatId === audioId ? entry.hlsAudio?.find((f) => f.format_id === formatId) : null);
  let playlist = await loadPlaylist(source, find(source));
  if (controller.signal.aborted) return;
  if (!playlist) return response.writeHead(404).end();
  if (index === undefined) {
    return send(playlist.lines.map((line) => line.replace(/@(\d+)@/g, (_, i) => `r-${formatId}-${i}.ts${suffix}`)).join("\n"));
  }
  const options = { method: request.method, range: request.headers.range, signal: controller.signal };
  const fetchSegment = () => playlist?.assets[index] && fetchTrack(playlist.assets[index], options).catch(() => null);
  let upstream = await fetchSegment();
  if (!upstream?.ok && upstream?.status !== 416 && !controller.signal.aborted && playlist.assets[index]) {
    await upstream?.body?.cancel();
    pending = resolve(id, pending);
    source = await pending;
    playlist = await loadPlaylist(source, find(source));
    upstream = await fetchSegment();
  }
  if (controller.signal.aborted) return;
  return sendSegment(response, upstream);
}

async function sendSegment(response, upstream) {
  if (!upstream?.ok && upstream?.status !== 416) {
    await upstream?.body?.cancel();
    return response.writeHead(502).end();
  }
  const outgoing = { "Content-Type": upstream.headers.get("content-type") || "video/mp2t", "Cache-Control": "private, no-store" };
  for (const header of ["content-length", "content-range", "accept-ranges"]) {
    if (upstream.headers.has(header)) outgoing[header] = upstream.headers.get(header);
  }
  response.writeHead(upstream.status, outgoing);
  if (!upstream.body) return response.end();
  await pipeline(Readable.fromWeb(upstream.body), response).catch(() => response.destroy());
}
