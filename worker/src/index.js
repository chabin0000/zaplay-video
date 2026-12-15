const YOUTUBE_SEARCH_URL = "https://www.googleapis.com/youtube/v3/search";
const ALLOWED_ORIGINS = new Set([
  "http://localhost:5173",
  "http://localhost:4173",
]);

function corsHeaders(origin) {
  const headers = {
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };

  if (origin && ALLOWED_ORIGINS.has(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }

  return headers;
}

function jsonResponse(origin, status, body) {
  return Response.json(body, {
    status,
    headers: {
      ...corsHeaders(origin),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function errorResponse(origin, status, code, message) {
  return jsonResponse(origin, status, { error: { code, message } });
}

function isQuotaError(payload) {
  const reasons = Array.isArray(payload?.error?.errors)
    ? payload.error.errors.map((item) => item?.reason)
    : [];
  return reasons.some((reason) => reason === "quotaExceeded" || reason === "dailyLimitExceeded");
}

function isConfigurationError(payload) {
  const reasons = Array.isArray(payload?.error?.errors)
    ? payload.error.errors.map((item) => item?.reason)
    : [];
  return reasons.some((reason) => reason === "keyInvalid" || reason === "accessNotConfigured");
}

function normalizeItems(payload) {
  if (!Array.isArray(payload?.items)) return [];

  return payload.items
    .filter((item) => typeof item?.id?.videoId === "string")
    .map((item) => ({
      videoId: item.id.videoId,
      title: item.snippet?.title ?? "",
      channelTitle: item.snippet?.channelTitle ?? "",
      publishedAt: item.snippet?.publishedAt ?? "",
      thumbnail:
        item.snippet?.thumbnails?.medium?.url ??
        item.snippet?.thumbnails?.default?.url ??
        "",
      youtubeUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(item.id.videoId)}`,
    }));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") ?? "";

    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      return errorResponse("", 403, "ORIGIN_NOT_ALLOWED", "This origin is not allowed.");
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (url.pathname !== "/api/search") {
      return errorResponse(origin, 404, "NOT_FOUND", "Endpoint not found.");
    }

    if (request.method !== "GET") {
      return errorResponse(origin, 405, "METHOD_NOT_ALLOWED", "Only GET requests are accepted.");
    }

    const query = url.searchParams.get("q")?.trim() ?? "";
    const pageToken = url.searchParams.get("pageToken")?.trim() ?? "";
    if (!query || query.length > 100) {
      return errorResponse(origin, 400, "INVALID_QUERY", "Search query is required.");
    }
    if (pageToken.length > 500) {
      return errorResponse(origin, 400, "INVALID_PAGE_TOKEN", "Page token is invalid.");
    }

    if (!env.YOUTUBE_API_KEY) {
      return errorResponse(
        origin,
        500,
        "SERVER_CONFIGURATION_ERROR",
        "Search service is not configured.",
      );
    }

    const params = new URLSearchParams({
      part: "snippet",
      type: "video",
      maxResults: "20",
      q: query,
      key: env.YOUTUBE_API_KEY,
    });
    if (pageToken) params.set("pageToken", pageToken);

    try {
      const youtubeResponse = await fetch(`${YOUTUBE_SEARCH_URL}?${params.toString()}`, {
        headers: { Accept: "application/json" },
      });
      const payload = await youtubeResponse.json();

      if (!youtubeResponse.ok) {
        if (isQuotaError(payload)) {
          return errorResponse(origin, 429, "QUOTA_EXCEEDED", "YouTube API quota exceeded.");
        }
        if (isConfigurationError(payload)) {
          return errorResponse(
            origin,
            500,
            "SERVER_CONFIGURATION_ERROR",
            "Search service is not configured.",
          );
        }
        return errorResponse(origin, 502, "UPSTREAM_ERROR", "Search temporarily unavailable.");
      }

      return jsonResponse(origin, 200, {
        items: normalizeItems(payload),
        nextPageToken:
          typeof payload?.nextPageToken === "string" ? payload.nextPageToken : null,
      });
    } catch {
      return errorResponse(origin, 502, "UPSTREAM_ERROR", "Search temporarily unavailable.");
    }
  },
};
