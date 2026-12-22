export const connectorPath = "/connect-media-server";
export const maxChunk = 64 * 1024;
export const maxRequests = 12;
export const mediaWindow = 8;

const videoId = "[A-Za-z0-9_-]{11}";
const mediaId = "[a-f0-9-]{36}";
const mediaPath = new RegExp(`^/api/media/(?:track/${videoId}/(?:video|audio|muxed)(?:-[0-9]{1,5})?|(?:stream|download)/${mediaId})$`);
export const hlsPath = new RegExp(`^/api/media/hls/(${videoId})/([0-9]{1,5}|live)/(master\\.m3u8|r-[0-9]{1,5}\\.m3u8|r-[0-9]{1,5}-(?:init-)?[0-9]{1,16}\\.ts)$`);
const controlPath = new RegExp(`^/api/(?:search|home|health|media/(?:status/${mediaId}|metadata/${videoId}))$`);

export function mediaScope(path) {
  return hlsPath.test(path) ? path.slice(0, path.lastIndexOf("/")) : path;
}

export function requestKind(method, path) {
  if (["GET", "HEAD", "OPTIONS"].includes(method) && (mediaPath.test(path) || hlsPath.test(path))) return "media";
  if ((method === "GET" && controlPath.test(path)) || (method === "POST" && path === "/api/media/prepare")) return "control";
  return null;
}

export function responseHeaders(headers) {
  const allowed = ["content-type", "content-length", "content-range", "content-disposition", "accept-ranges"];
  return Object.fromEntries(allowed.flatMap((key) => headers.has(key) ? [[key, headers.get(key)]] : []));
}
