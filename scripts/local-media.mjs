import { execFile } from "node:child_process";
import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { CacheManager } from "../recovered-gas-v14/media-server/src/cache-manager.js";
import { JobStore } from "../recovered-gas-v14/media-server/src/job-store.js";
import { parseRange } from "../recovered-gas-v14/media-server/src/range-response.js";
import { createHmac, timingSafeEqual } from "node:crypto";

const exec = promisify(execFile);
const videoIdPattern = /^[A-Za-z0-9_-]{11}$/;
const maxBytes = 500 * 1024 * 1024;
const splitFormat = "bv[ext=mp4][vcodec^=avc1][height<=720]+ba[ext=m4a]";
const trackId = /^[A-Za-z0-9_-]{11}$/;

function trackResolver() {
  const entries = new Map();
  return async (id) => {
    const cached = entries.get(id);
    if (cached?.until > Date.now()) return cached.promise;
    if (entries.size >= 64) entries.delete(entries.keys().next().value);
    const promise = exec("yt-dlp", ["--ignore-config", "--no-playlist", "--no-warnings", "--js-runtimes", "node",
      "--socket-timeout", "12", "--skip-download", "--dump-single-json", "-f", splitFormat,
      "--", `https://www.youtube.com/watch?v=${id}`,
    ], { windowsHide: true, timeout: 25_000, maxBuffer: 10 * 1024 * 1024 }).then(({ stdout }) => {
      const info = JSON.parse(stdout);
      const tracks = info.requested_formats || [];
      if (tracks.length !== 2 || tracks.some((track) => {
        const url = new URL(track.url);
        return url.protocol !== "https:" || !url.hostname.endsWith(".googlevideo.com");
      })) throw new Error("Compatible separate tracks unavailable");
      return { video: tracks[0].url, audio: tracks[1].url, likeCount: Number.isSafeInteger(info.like_count) ? info.like_count : null };
    }).catch((error) => { if (entries.get(id)?.promise === promise) entries.delete(id); throw error; });
    entries.set(id, { until: Date.now() + 10 * 60_000, promise });
    return promise;
  };
}

export function mediaToken(secret, path, expires) {
  return createHmac("sha256", secret).update(`${path}:${expires}`).digest("hex");
}

export function authorizedMediaUrl(url, secret) {
  const expires = url.searchParams.get("expires") || "";
  const token = url.searchParams.get("token") || "";
  if (!/^\d{13}$/.test(expires) || Number(expires) < Date.now() || !/^[a-f0-9]{64}$/.test(token)) return false;
  return timingSafeEqual(Buffer.from(token), Buffer.from(mediaToken(secret, url.pathname, expires)));
}

async function streamTrack(request, response, remote, kind) {
  const controller = new AbortController();
  response.once("close", () => controller.abort());
  const headers = { "Accept-Encoding": "identity" };
  if (request.headers.range) headers.Range = request.headers.range;
  const upstream = await fetch(remote, { method: request.method, headers, redirect: "error", signal: controller.signal });
  const outgoing = { "Content-Type": `${kind}/mp4`, "Cache-Control": "private, no-store" };
  for (const key of ["accept-ranges", "content-length", "content-range"]) {
    if (upstream.headers.has(key)) outgoing[key] = upstream.headers.get(key);
  }
  response.writeHead(upstream.status, outgoing);
  if (!upstream.body) return response.end();
  try {
    for await (const chunk of upstream.body) {
      if (!response.write(chunk)) await new Promise((resolve) => {
        const ready = () => { response.off("drain", ready); response.off("close", ready); resolve(); };
        response.once("drain", ready).once("close", ready);
      });
      if (response.destroyed) return;
    }
    response.end();
  } catch (error) { response.destroy(error); }
}

async function prepareVideo(cache, job, jobs) {
  const work = await fs.mkdtemp(path.join(cache.cacheDir, "work-"));
  const output = path.join(cache.cacheDir, `${job.mediaId}.mp4`);
  const sourceUrl = `https://www.youtube.com/watch?v=${job.videoId}`;
  try {
    jobs.update(job.mediaId, { stage: "downloading", overallProgress: 15 });
    const { stdout } = await exec("yt-dlp", [
      "--ignore-config", "--no-playlist", "--no-warnings", "--no-progress", "--socket-timeout", "15",
      "--js-runtimes", "node", "--max-filesize", String(maxBytes),
      "-f", "bv[ext=mp4][vcodec^=avc1][height<=720]+ba[ext=m4a]/b[ext=mp4][height<=720]/bv*[height<=480]+ba/b[height<=480]",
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
    throw new Error("영상을 준비하지 못했습니다. 원본 YouTube 링크에서 열 수 있습니다.");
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
  const resolveTracks = trackResolver();
  return async function localMedia(request, response, url) {
    const [, action, id, extra] = url.pathname.slice("/api/media".length).split("/");
    if (action === "track" && trackId.test(id || "") && ["video", "audio"].includes(extra) &&
      url.pathname === `/api/media/track/${id}/${extra}` && ["GET", "HEAD"].includes(request.method)) {
      const tracks = await resolveTracks(id);
      return streamTrack(request, response, tracks[extra], extra);
    }
    if (action === "metadata" && trackId.test(id || "") && !extra && request.method === "GET") {
      try { return send(response, 200, { status: "ready", likeCount: (await resolveTracks(id)).likeCount }); }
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
      if (!body.download) {
        try {
          await resolveTracks(body.videoId);
          return send(response, 200, { mediaId: body.videoId, status: "ready", streamUrl: `/api/media/track/${body.videoId}/video`, audioUrl: `/api/media/track/${body.videoId}/audio` });
        } catch { /* Unsupported source formats continue through MP4 preparation. */ }
      }
      const cached = cache.getByVideoId(body.videoId);
      if (cached) {
        await cache.touch(cached.mediaId);
        return send(response, 200, { mediaId: cached.mediaId, status: "ready", overallProgress: 100 });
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
