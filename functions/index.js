const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");

const youtubeApiKey = defineSecret("YOUTUBE_API_KEY");
const YOUTUBE_SEARCH_URL = "https://www.googleapis.com/youtube/v3/search";

function sendError(response, status, code, message) {
  response.status(status).json({ error: { code, message } });
}

exports.search = onRequest(
  {
    region: "us-central1",
    timeoutSeconds: 30,
    maxInstances: 10,
    secrets: [youtubeApiKey],
  },
  async (request, response) => {
    response.set("Cache-Control", "private, no-store");

    if (request.method !== "GET") {
      response.set("Allow", "GET");
      return sendError(response, 405, "METHOD_NOT_ALLOWED", "Only GET requests are accepted.");
    }

    const query = typeof request.query.q === "string" ? request.query.q.trim() : "";
    if (!query || query.length > 100) {
      return sendError(response, 400, "INVALID_QUERY", "A search term between 1 and 100 characters is required.");
    }

    const params = new URLSearchParams({
      part: "snippet",
      type: "video",
      maxResults: "20",
      q: query,
      key: youtubeApiKey.value(),
    });

    try {
      const youtubeResponse = await fetch(`${YOUTUBE_SEARCH_URL}?${params.toString()}`, {
        headers: { Accept: "application/json" },
      });
      const payload = await youtubeResponse.json();

      if (!youtubeResponse.ok) {
        const reasons = Array.isArray(payload?.error?.errors)
          ? payload.error.errors.map((item) => item?.reason)
          : [];
        const quotaExceeded = reasons.some((reason) => reason === "quotaExceeded" || reason === "dailyLimitExceeded");
        logger.error("YouTube search request failed", {
          status: youtubeResponse.status,
          reasons,
        });
        return sendError(
          response,
          quotaExceeded ? 429 : 502,
          quotaExceeded ? "QUOTA_EXCEEDED" : "UPSTREAM_ERROR",
          quotaExceeded ? "API quota exceeded." : "Search temporarily unavailable.",
        );
      }

      const items = Array.isArray(payload.items)
        ? payload.items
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
            }))
        : [];

      return response.status(200).json({ items });
    } catch (error) {
      logger.error("Unexpected search function error", { message: error?.message });
      return sendError(response, 500, "SEARCH_UNAVAILABLE", "Search temporarily unavailable.");
    }
  },
);
