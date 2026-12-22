import { execFile } from "node:child_process";
import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { CacheManager } from "./media/cache-manager.js";
import { JobStore } from "./media/job-store.js";
import { parseRange } from "./media/range-response.js";
import { createHmac, timingSafeEqual } from "node:crypto";
import { createSourceResolver, extractorOptions, fetchTrack } from "./source-tracks.mjs";
import { prepareHls, prepareLive, serveHls } from "./hls-media.mjs";
import { hlsPath } from "../relay/protocol.mjs";

const exec = promisify(execFile);
const videoIdPattern = /^[A-Za-z0-9_-]{11}$/;
const maxBytes = 500 * 1024 * 1024;

export function mediaToken(secret, path, expires) {
  return createHmac("sha256", secret).update(`${path}:${expires}`).digest("hex");
}

export function authorizedMediaUrl(url, secret) {
  const expires = url.searchParams.get("expires") || "";
  const token = url.searchParams.get("token") || "";
  if (!/^\d{13}$/.test(expires) || Number(expires) < Date.now() || !/^[a-f0-9]{64}$/.test(token)) return false;
  return timingSafeEqual(Buffer.from(token), Buffer.from(mediaToken(secret, url.pathname, expires)));
}

async function streamTrack(request, response, resolve, id, kind, formatId) {
  const controller = new AbortController();
  response.once("close", () => controller.abort());
  const options = { method: request.method, range: request.headers.range, signal: controller.signal };
  let pending = resolve(id);
  const source = await pending;
  const defaultTrack = (entry) => kind === "audio" ? entry.audio?.[0] : entry[kind];
  const prepared = formatId ? null : await source.playback.get("normal");
  let track = formatId ? source.formats.find((f) => f.format_id === formatId) : prepared?.[kind] || defaultTrack(source);
  let upstream;
  if (track) upstream = await fetchTrack(track, options).catch(() => null);
  if (controller.signal.aborted) return;
  if (!upstream?.ok && upstream?.status !== 416) {
    await upstream?.body?.cancel();
    pending = resolve(id, pending);
    const refreshed = await pending;
    // Byte offsets belong to the selected format, including after a CDN URL refresh.
    const sameFormat = formatId || track?.format_id;
    track = sameFormat ? refreshed.formats.find((f) => f.format_id === sameFormat) : defaultTrack(refreshed);
    upstream = track ? await fetchTrack(track, options).catch(() => null) : null;
  }
  if (controller.signal.aborted) return;
  if (!upstream?.ok && upstream?.status !== 416) {
    await upstream?.body?.cancel();
    return response.writeHead(502).end();
  }
  const outgoing = { "Content-Type": kind === "audio" ? "audio/mp4" : "video/mp4", "Cache-Control": "private, no-store" };
  for (const key of ["accept-ranges", "content-length", "content-range"]) {
    if (upstream.headers.has(key)) outgoing[key] = upstream.headers.get(key);
  }
  response.writeHead(upstream.status, outgoing);
  if (!upstream.body) return response.end();
  await pipeline(Readable.fromWeb(upstream.body), response).catch(() => response.destroy());
}

async function prepareVideo(cache, job, jobs) {
  const work = await fs.mkdtemp(path.join(cache.cacheDir, "work-"));
  const output = path.join(cache.cacheDir, `${job.mediaId}.mp4`);
  const sourceUrl = `https://www.youtube.com/watch?v=${job.videoId}`;
  try {
    jobs.update(job.mediaId, { stage: "downloading", overallProgress: 15 });
    const { stdout } = await exec("yt-dlp", [
      ...extractorOptions, "--no-progress", "--check-formats", "--socket-timeout", "15", "--max-filesize", String(maxBytes),
      "--match-filter", "!is_live",
      "-f", "bv[ext=mp4][vcodec^=avc1][height<=720]+ba[ext=m4a]/b[ext=mp4][height<=720]/bv[height<=480]+ba/b[height<=480]/w",
      "--merge-output-format", "mkv", "--output", path.join(work, "source.%(ext)s"),
      "--print", "after_move:%(filepath)j", "--print", "after_move:%(title)j", "--", sourceUrl,
    ], { windowsHide: true, timeout: 8 * 60_000, maxBuffer: 512 * 1024 });
    const [downloaded, title] = stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
    if (typeof downloaded !== "string" || path.dirname(path.resolve(downloaded)) !== work) throw new Error("Unexpected source path");
    if ((await fs.stat(downloaded)).size > maxBytes) throw new Error("Source too large");
    const probe = await exec("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,codec_type:format=duration", "-of", "json", downloaded], { windowsHide: true, timeout: 30_000 });
    const { streams, format } = JSON.parse(probe.stdout);
    const video = streams.find((stream) => stream.codec_type === "video");
    const audio = streams.find((stream) => stream.codec_type === "audio");
    jobs.update(job.mediaId, { stage: "processing", overallProgress: 75 });
    await exec("ffmpeg", ["-v", "error", "-nostdin", "-i", downloaded, "-map", "0:v:0", "-map", "0:a:0?",
      "-c:v", video?.codec_name === "h264" ? "copy" : "libx264",
      ...(video?.codec_name === "h264" ? [] : ["-preset", "veryfast", "-pix_fmt", "yuv420p"]),
      "-c:a", audio?.codec_name === "aac" ? "copy" : "aac", "-movflags", "+faststart", "-y", output,
    ], { windowsHide: true, timeout: 8 * 60_000, maxBuffer: 512 * 1024 });
    return await cache.add({ mediaId: job.mediaId, videoId: job.videoId, filePath: output, title, duration: Number(format?.duration) });
  } catch (error) {
    await fs.rm(output, { force: true });
    console.error(`Video preparation failed (${error.code ?? error.name}).`);
    throw Object.assign(new Error("Video preparation failed"), {
      publicMessage: "이 영상을 준비하지 못했습니다. 원본 링크에서 재생 가능 여부를 확인해 주세요.",
    });
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

function publicState(job) {
  const { mediaId, status, stage, overallProgress, error } = job;
  return { mediaId, status, stage, overallProgress, error };
}

function sendVideo(request, response, entry, download) {
  const range = parseRange(request.headers.range, entry.size);
  if (request.headers.range && !range) {
    response.writeHead(416, { "Content-Range": `bytes */${entry.size}` }).end();
    return;
  }
  const headers = {
    "Content-Type": "video/mp4", "Accept-Ranges": "bytes", "Cache-Control": "private, no-store",
    "Content-Length": range ? range.end - range.start + 1 : entry.size,
  };
  if (range) headers["Content-Range"] = `bytes ${range.start}-${range.end}/${entry.size}`;
  if (download) {
    const name = entry.title.replace(/[\x00-\x1f<>:"/\\|?*]/g, "_").slice(0, 100);
    headers["Content-Disposition"] = `attachment; filename="${entry.videoId}.mp4"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}.mp4`;
  }
  response.writeHead(range ? 206 : 200, headers);
  if (request.method === "HEAD") return response.end();
  const stream = createReadStream(entry.filePath, range || undefined);
  response.once("close", () => stream.destroy());
  stream.on("error", () => response.destroy());
  stream.pipe(response);
}

export async function createLocalMedia({ send, fail }) {
  const cache = new CacheManager({ cacheDir: path.resolve(".runtime/media"), maxSingleFileSize: maxBytes, maxSize: 2 * 1024 ** 3 });
  await cache.init();
  const jobs = new JobStore();
  const sources = createSourceResolver();
  return async function localMedia(request, response, url) {
    if (hlsPath.test(url.pathname) && ["GET", "HEAD"].includes(request.method)) return serveHls(request, response, url, sources.resolve);
    const [, action, id, extra] = url.pathname.slice("/api/media".length).split("/");
    const track = /^(video|audio|muxed)(?:-([0-9]{1,5}))?$/.exec(extra || "");
    if (action === "track" && videoIdPattern.test(id || "") && track && url.pathname === `/api/media/track/${id}/${extra}` && ["GET", "HEAD"].includes(request.method)) {
      return streamTrack(request, response, sources.resolve, id, track[1], track[2]);
    }
    if (action === "metadata" && videoIdPattern.test(id || "") && !extra && request.method === "GET") {
      try { return send(response, 200, { status: "ready", likeCount: (await sources.resolve(id)).likeCount }); }
      catch { return send(response, 200, { status: "error" }); }
    }
    if (extra !== undefined) return fail(response, 404, "NOT_FOUND");
    if (action === "prepare" && !id && request.method === "POST") {
      if (!request.headers["content-type"]?.startsWith("application/json")) return fail(response, 415, "INVALID_REQUEST");
      let payload = "";
      for await (const chunk of request) {
        payload += chunk.toString();
        if (payload.length > 4096) return fail(response, 413, "REQUEST_TOO_LARGE");
      }
      let body;
      try { body = JSON.parse(payload); } catch { return fail(response, 400, "INVALID_REQUEST"); }
      if (typeof body?.videoId !== "string" || !videoIdPattern.test(body.videoId)) return fail(response, 400, "INVALID_VIDEO");
      const cached = cache.getByVideoId(body.videoId);
      if (cached) {
        await cache.touch(cached.mediaId);
        return send(response, 200, { mediaId: cached.mediaId, status: "ready", overallProgress: 100 });
      }
      const source = await sources.resolve(body.videoId).catch(() => null);
      if (source?.upcoming) return send(response, 200, { status: "error", error: {
        code: "LIVE_UPCOMING", message: "아직 방송이 시작되지 않았습니다. 시작 시간에 다시 열어 주세요.",
      } });
      if (source?.live) {
        if (body.download) return send(response, 200, { status: "error", error: {
          code: "LIVE_DOWNLOAD", message: "진행 중인 실시간 방송은 다운로드할 수 없습니다.",
        } });
        if (await prepareLive(source)) return send(response, 200, {
          mediaId: body.videoId, status: "ready", likeCount: source.likeCount,
          streamUrl: `/api/media/hls/${body.videoId}/live/master.m3u8`, hls: true, live: true,
        });
        return send(response, 200, { status: "error", error: {
          code: "LIVE_UNAVAILABLE", message: "실시간 방송을 불러오지 못했습니다. 잠시 후 다시 열거나 YouTube에서 확인해 주세요.",
        } });
      }
      if (!body.download && source?.unavailable) return send(response, 200, { status: "error", error: {
        code: "SOURCE_UNAVAILABLE", message: "원본에서 재생할 수 없는 영상입니다. YouTube 원본 링크를 확인해 주세요.",
      } });
      if (source && !body.download && body.fallback !== "file") {
        try {
          const modern = body.playbackVersion === 2;
          const direct = sources.playable(body.videoId, body.fallback === "compatible");
          const hls = modern && !body.fallback ? prepareHls(source).catch(() => null) : null;
          const { video, audio, muxed, likeCount, unavailable } = await direct;
          if (unavailable) return send(response, 200, { status: "error", error: {
            code: "SOURCE_UNAVAILABLE", message: "원본에서 재생할 수 없는 영상입니다. YouTube 원본 링크를 확인해 주세요.",
          } });
          const prefix = `/api/media/track/${body.videoId}/`;
          if (muxed && modern) return send(response, 200, { mediaId: body.videoId, status: "ready", likeCount, streamUrl: `${prefix}muxed-${muxed.format_id}` });
          if (video) return send(response, 200, { mediaId: body.videoId, status: "ready", likeCount,
            streamUrl: `${prefix}video${modern ? `-${video.format_id}` : ""}`, audioUrl: `${prefix}audio${modern ? `-${audio.format_id}` : ""}` });
          const hlsAudio = await hls;
          if (hlsAudio) return send(response, 200, { mediaId: body.videoId, status: "ready", likeCount,
            streamUrl: `/api/media/hls/${body.videoId}/${hlsAudio.format_id}/master.m3u8`, hls: true });
        } catch { /* Continue through MP4 preparation. */ }
      }
      const prior = jobs.getByVideoId(body.videoId);
      if (prior?.status !== "processing" && prior) jobs.forget(prior.mediaId);
      const job = jobs.enqueue(body.videoId, (entry) => prepareVideo(cache, entry, jobs), { priority: body.priority === "background" ? "background" : "foreground" });
      return send(response, 202, publicState(job));
    }
    if (!/^[0-9a-f-]{36}$/.test(id || "") || !["GET", "HEAD"].includes(request.method)) return fail(response, 404, "NOT_FOUND");
    const entry = cache.getByMediaId(id);
    if (action === "status") {
      if (entry) return send(response, 200, { mediaId: id, status: "ready", overallProgress: 100 });
      const job = jobs.get(id);
      if (job && job.status !== "ready") return send(response, 200, publicState(job));
    }
    if (entry && ["stream", "download"].includes(action)) return sendVideo(request, response, entry, action === "download");
    return fail(response, 404, "MEDIA_NOT_AVAILABLE");
  };
}
