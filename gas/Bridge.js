function searchVideos(query, pageToken, liveOnly) {
  if (typeof query !== "string" || query.trim().length < 1 || query.length > 100 ||
      (pageToken && !/^(20|40|60|80)$/.test(pageToken))) throw new Error("검색 조건을 확인하세요.");
  const suffix = "?q=" + encodeURIComponent(query) + (pageToken ? "&pageToken=" + encodeURIComponent(pageToken) : "") +
    (liveOnly === true ? "&live=1" : "");
  return bridgeFetch_("/api/search" + suffix);
}

function liveRecommendations() {
  return bridgeFetch_("/api/home?live=1");
}

function homeRecommendations(page, feedId) {
  if (!Number.isInteger(page) || page < 0 || page > 99 || typeof feedId !== "string" ||
      (feedId ? !/^\d{13}$/.test(feedId) : page !== 0)) throw new Error("추천 페이지를 확인하세요.");
  return bridgeFetch_("/api/home?page=" + page + (feedId ? "&feed=" + feedId : ""));
}

function requestMedia(path, body) {
  const prepare = path === "/api/media/prepare";
  if (!prepare && !/^\/api\/media\/(?:status\/[a-f0-9-]{36}|metadata\/[A-Za-z0-9_-]{11})$/.test(path)) throw new Error("지원하지 않는 요청입니다.");
  if (prepare && (typeof body?.videoId !== "string" || !/^[A-Za-z0-9_-]{11}$/.test(body.videoId))) throw new Error("영상 ID를 확인하세요.");
  const data = bridgeFetch_(path, prepare ? { videoId: body.videoId, priority: body.priority === "background" ? "background" : "foreground", download: body.download === true,
    fallback: ["compatible", "file"].includes(body.fallback) ? body.fallback : undefined, playbackVersion: body.playbackVersion === 2 ? 2 : undefined } : undefined);
  if (data.streamUrl) data.streamUrl = signedMediaUrl_(data.streamUrl);
  if (data.audioUrl) data.audioUrl = signedMediaUrl_(data.audioUrl);
  if (data.status === "ready" && /^[a-f0-9-]{36}$/.test(data.mediaId || "")) {
    data.streamUrl = signedMediaUrl_("/api/media/stream/" + data.mediaId);
    data.downloadUrl = signedMediaUrl_("/api/media/download/" + data.mediaId);
  }
  return data;
}

function bridgeFetch_(path, body) {
  const { origin, secret } = bridgeConfig_();
  const options = { muteHttpExceptions: true, followRedirects: false, headers: { Authorization: "Bearer " + secret } };
  if (body) Object.assign(options, { method: "post", contentType: "application/json", payload: JSON.stringify(body) });
  let response;
  try { response = UrlFetchApp.fetch(origin + path, options); }
  catch { throw new Error("영상 서버 연결을 확인하세요."); }
  const code = response.getResponseCode();
  if (code < 200 || code >= 300) throw new Error("영상 서버 요청 실패 (" + code + ")");
  return JSON.parse(response.getContentText());
}

function signedMediaUrl_(path) {
  const hls = /^\/api\/media\/hls\/[A-Za-z0-9_-]{11}\/(?:[0-9]{1,5}|live)\/master\.m3u8$/.test(path);
  if (!hls && !/^\/api\/media\/(?:track\/[A-Za-z0-9_-]{11}\/(?:video|audio|muxed)(?:-[0-9]{1,5})?|(?:stream|download)\/[a-f0-9-]{36})$/.test(path)) throw new Error("영상 주소가 올바르지 않습니다.");
  const expires = Date.now() + 6 * 60 * 60 * 1000;
  const { origin, secret } = bridgeConfig_();
  const scope = hls ? path.slice(0, path.lastIndexOf("/")) : path;
  const token = Utilities.computeHmacSha256Signature(scope + ":" + expires, secret)
    .map((byte) => ("0" + (byte & 255).toString(16)).slice(-2)).join("");
  return origin + path + "?expires=" + expires + "&token=" + token;
}

function bridgeConfig_() {
  const properties = PropertiesService.getScriptProperties();
  const deployment = typeof relayDeploymentConfiguration_ === "function" ? relayDeploymentConfiguration_() : {};
  const origin = properties.getProperty("GAS_BRIDGE_ORIGIN") || deployment.origin;
  const secret = properties.getProperty("GAS_BRIDGE_SECRET") || deployment.secret;
  if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(origin || "") || !/^[a-f0-9]{64}$/.test(secret || "")) {
    throw new Error("영상 서버 연결이 아직 설정되지 않았습니다.");
  }
  return { origin, secret };
}
