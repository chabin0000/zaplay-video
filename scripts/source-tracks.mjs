import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
export const extractorOptions = ["--ignore-config", "--no-playlist", "--no-warnings", "--no-js-runtimes", "--js-runtimes", "node"];

export function mediaAddress(value) {
  const url = URL.parse(value);
  return url?.protocol === "https:" && !url.port && !url.username && !url.password &&
    url.hostname.endsWith(".googlevideo.com") ? url : null;
}

export async function fetchTrack(track, { method = "GET", range, signal }) {
  signal?.throwIfAborted();
  const headers = { "Accept-Encoding": "identity" };
  if (range) headers.Range = range;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6500);
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    let address = mediaAddress(track.url);
    for (let hop = 0; address && hop <= 3; hop++) {
      const response = await fetch(address, { method, headers, redirect: "manual", signal: requestSignal });
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      await response.body?.cancel();
      const destination = response.headers.get("location");
      address = destination && mediaAddress(URL.parse(destination, address)?.href);
    }
    throw new Error("Unusable media redirect");
  } finally {
    clearTimeout(timeout);
  }
}

async function probe(track) {
  if (!track) return false;
  try {
    const response = await fetchTrack(track, { range: "bytes=0-1", signal: AbortSignal.timeout(6500) });
    const playable = response.status === 206 && /^bytes 0-1\/\d+$/.test(response.headers.get("content-range") || "");
    if (playable) return (await response.arrayBuffer()).byteLength === 2;
    await response.body?.cancel();
  } catch { /* Try another source format. */ }
  return false;
}

export function createSourceResolver() {
  const entries = new Map();
  function resolve(id, previous) {
    const cached = entries.get(id);
    if (cached?.until > Date.now() && (!previous || cached.promise !== previous)) return cached.promise;
    if (entries.size >= 64 && !cached) entries.delete(entries.keys().next().value);
    const entry = { until: Infinity, playback: new Map() };
    entry.promise = exec("yt-dlp", [...extractorOptions, "--socket-timeout", "8", "--extractor-retries", "1",
      "--skip-download", "--dump-single-json", "--", `https://www.youtube.com/watch?v=${id}`,
    ], { windowsHide: true, timeout: 18_000, maxBuffer: 10 * 1024 * 1024 }).then(({ stdout }) => {
      const info = JSON.parse(stdout);
      const formats = (info.formats || []).filter((f) => /^[0-9]{1,5}$/.test(f.format_id) && mediaAddress(f.url));
      const expires = formats.map(({ url }) => Number(new URL(url).searchParams.get("expire")) * 1000).filter(Boolean);
      entry.until = Math.min(Date.now() + 15 * 60_000, ...expires.map((time) => time - 60_000));
      const avc = (f) => f.ext === "mp4" && f.vcodec?.startsWith("avc1") && f.height <= 720;
      const aac = (f) => f.acodec?.startsWith("mp4a");
      const direct = formats.filter((f) => f.protocol === "https");
      const hls = formats.filter((f) => f.protocol === "m3u8_native" || f.protocol === "m3u8");
      const live = info.is_live === true || info.live_status === "is_live";
      const video = direct.filter((f) => avc(f) && f.acodec === "none");
      const audio = direct.filter((f) => f.ext === "m4a" && f.vcodec === "none" && aac(f)).reverse();
      return {
        formats: direct, playback: entry.playback, playlists: new Map(),
        live, livePlaylists: cached?.livePlaylists || new Map(),
        liveVariants: live ? hls.filter((f) => avc(f) && aac(f) && f.width > 0) : [],
        video: video.at(-1),
        audio: [...audio.filter((f) => !f.audio_channels || f.audio_channels <= 2), ...audio.filter((f) => f.audio_channels > 2)],
        muxed: direct.findLast((f) => avc(f) && aac(f)),
        hlsVideo: hls.filter((f) => f.height >= 240 && avc(f) && f.acodec === "none"),
        hlsAudio: hls.filter((f) => f.vcodec === "none" && f.audio_ext === "mp4"),
        likeCount: Number.isSafeInteger(info.like_count) && info.like_count >= 0 ? info.like_count : null,
      };
    }).catch((error) => {
      const diagnostic = typeof error.stderr === "string" ? error.stderr : "";
      if (/will begin|will premiere|premiere in|upcoming live/i.test(diagnostic)) {
        entry.until = Date.now() + 15_000;
        return { upcoming: true, unavailable: true, formats: [], playback: entry.playback };
      }
      if (/private video|video (?:unavailable|has been removed)|not available in your country|live stream recording is not available|sign in to confirm your age|members.only/i.test(diagnostic)) {
        entry.until = Date.now() + 60_000;
        return { unavailable: true, formats: [], playback: entry.playback };
      }
      if (entries.get(id) === entry) entries.delete(id);
      throw error;
    });
    entries.set(id, entry);
    return entry.promise;
  }

  async function playable(id, compatible) {
    const source = await resolve(id);
    if (source.unavailable) return source;
    const mode = compatible ? "compatible" : "normal";
    if (!source.playback.has(mode)) {
      const verify = async () => {
        const { video, audio, muxed, likeCount } = source;
        const muxedReady = probe(muxed);
        if (!compatible && video && audio.length && (!muxed || video.height > muxed.height || !await muxedReady)) {
          const [videoReady, ...audioReady] = await Promise.all([probe(video), ...audio.slice(0, 4).map(probe)]);
          const audioIndex = audioReady.indexOf(true);
          if (videoReady && audioIndex >= 0) return { video, audio: audio[audioIndex], likeCount };
        }
        if (await muxedReady) return { muxed, likeCount };
        return { likeCount };
      };
      const pending = verify().then((result) => {
        if (!result.video && !result.muxed) source.playback.delete(mode);
        return result;
      });
      source.playback.set(mode, pending);
    }
    return source.playback.get(mode);
  }

  return { playable, resolve };
}
