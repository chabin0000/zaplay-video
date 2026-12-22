const mediaPath = (path) => `/api/media/${path}`;
export const DEFAULT_MEDIA_READY_TIMEOUT_MS = 20 * 60 * 1000;

export class MediaApiError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "MediaApiError";
    this.code = code;
  }
}

async function requestJson(path, options = {}) {
  if (globalThis.google?.script?.run) {
    options.signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const aborted = () => reject(options.signal.reason);
      options.signal?.addEventListener("abort", aborted, { once: true });
      const finish = (callback) => (value) => {
        options.signal?.removeEventListener("abort", aborted);
        callback(value);
      };
      google.script.run.withSuccessHandler(finish(resolve)).withFailureHandler(finish(reject))
        .requestMedia(path, options.body ? JSON.parse(options.body) : null);
    });
  }
  let response;
  try {
    response = await fetch(path, options);
  } catch (error) {
    if (error.name === "AbortError") throw error;
    throw new MediaApiError("MEDIA_UNAVAILABLE", "Local Media Server is unavailable.");
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new MediaApiError(data?.error?.code || "MEDIA_UNAVAILABLE", data?.error?.message || "Media request failed.");
  }
  return data;
}

export function prepareMedia(videoId, { priority = "foreground", fallback, signal } = {}) {
  return requestJson(mediaPath("prepare"), {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ videoId, priority, fallback, playbackVersion: 2 }),
    signal,
  });
}

export function prepareDownload(videoId, options = {}) {
  return requestJson(mediaPath("prepare"), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ videoId, download: true }), signal: options.signal,
  }).then((state) => {
    options.onProgress?.(state);
    if (state.status === "error") throw new MediaApiError(state.error?.code, state.error?.message);
    return state.status === "ready" ? state : waitForMediaReady(state.mediaId, options);
  });
}

export function getMediaStatus(mediaId, { signal } = {}) {
  return requestJson(mediaPath(`status/${encodeURIComponent(mediaId)}`), { headers: { Accept: "application/json" }, signal });
}

export function buildDownloadUrl(mediaId) {
  return mediaPath(`download/${encodeURIComponent(mediaId)}`);
}

export function buildPlaybackUrl(state) {
  if (state.streamUrl) return state.streamUrl;
  if (!/^[a-f0-9-]{36}$/.test(state.mediaId || "")) throw new MediaApiError("MEDIA_NOT_AVAILABLE", "재생 주소를 확인할 수 없습니다.");
  return mediaPath(`stream/${encodeURIComponent(state.mediaId)}`);
}

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/** Fetch statistics for the selected video only, independently of playback. */
export async function loadVideoDetails(videoId, { signal, timeoutMs = 90_000, pollIntervalMs = 1500 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const state = await requestJson(`/api/media/metadata/${encodeURIComponent(videoId)}`, { signal });
    if (state.status === "ready") return state;
    if (state.status === "error") throw new MediaApiError("METADATA_UNAVAILABLE", "Video statistics are unavailable.");
    await delay(pollIntervalMs);
  }
  throw new MediaApiError("METADATA_TIMEOUT", "Video statistics timed out.");
}

/** processing 상태를 제한 시간 동안만 확인해 무한 polling을 막는다. */
export async function waitForMediaReady(mediaId, {
  timeoutMs = DEFAULT_MEDIA_READY_TIMEOUT_MS,
  pollIntervalMs = globalThis.google?.script?.run ? 2000 : 500,
  getStatus = getMediaStatus,
  onProgress = () => {},
  signal,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const state = await getStatus(mediaId, { signal });
    onProgress(state);
    if (state.status === "ready") return state;
    if (state.status === "error") {
      throw new MediaApiError(state.error?.code || "PREPARE_FAILED", state.error?.message || "Video preparation failed.");
    }
    await delay(pollIntervalMs);
  }
  throw new MediaApiError("PREPARE_TIMEOUT", "Video preparation timed out.");
}

export async function prepareAndWait(videoId, options) {
  const state = await prepareMedia(videoId, options);
  options?.onProgress?.(state);
  if (state.status === "ready") return state;
  if (state.status === "error") throw new MediaApiError(state.error?.code || "PREPARE_FAILED", state.error?.message || "영상을 준비하지 못했습니다.");
  return waitForMediaReady(state.mediaId, options);
}
