export const connectorPath = "/connect-media-server";
export const maxChunk = 64 * 1024;
export const maxRequests = 12;

const videoId = "[A-Za-z0-9_-]{11}";
const mediaId = "[a-f0-9-]{36}";
const mediaPath = new RegExp(`^/api/media/(?:track/${videoId}/(?:video|audio)|(?:stream|download)/${mediaId})$`);
const controlPath = new RegExp(`^/api/(?:search|health|media/(?:status/${mediaId}|metadata/${videoId}))$`);

export function requestKind(method, path) {
  if (["GET", "HEAD", "OPTIONS"].includes(method) && mediaPath.test(path)) return "media";
  if ((method === "GET" && controlPath.test(path)) || (method === "POST" && path === "/api/media/prepare")) return "control";
  return null;
}

export function responseHeaders(headers) {
  const allowed = ["content-type", "content-length", "content-range", "content-disposition", "accept-ranges"];
  return Object.fromEntries(allowed.flatMap((key) => headers.has(key) ? [[key, headers.get(key)]] : []));
}
