export class SearchApiError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SearchApiError";
    this.code = code;
  }
}

const SEARCH_API_URL = import.meta.env?.VITE_SEARCH_API_URL || "/api/search";

/** 독립 Cloudflare Worker에 공개 YouTube metadata 검색 요청을 보낸다. */
export async function searchVideos(query, signal, pageToken = "") {
  if (globalThis.google?.script?.run) {
    const data = await new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const aborted = () => reject(signal.reason);
      signal?.addEventListener("abort", aborted, { once: true });
      const finish = (callback) => (value) => {
        signal?.removeEventListener("abort", aborted);
        callback(value);
      };
      google.script.run.withSuccessHandler(finish(resolve)).withFailureHandler(finish(reject)).searchVideos(query, pageToken);
    });
    if (!Array.isArray(data?.items)) throw new SearchApiError("SEARCH_UNAVAILABLE", "검색 서버에 연결하지 못했습니다.");
    return data;
  }
  let response;
  const params = new URLSearchParams({ q: query });
  if (pageToken) params.set("pageToken", pageToken);

  try {
    response = await fetch(`${SEARCH_API_URL}?${params.toString()}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    throw new SearchApiError("NETWORK_ERROR", "Network unavailable.");
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    // 서버가 JSON을 반환하지 못한 경우에도 내부 응답 내용을 노출하지 않는다.
  }

  if (!response.ok) {
    const code = data?.error?.code;
    if (code === "QUOTA_EXCEEDED") {
      throw new SearchApiError(code, "API quota exceeded.");
    }
    throw new SearchApiError(code ?? "SEARCH_UNAVAILABLE", "Search temporarily unavailable.");
  }

  // 성공 상태여도 JSON 형식이 아니면 결과 0개로 숨기지 않고 서버 오류로 표시한다.
  if (!data || !Array.isArray(data.items)) {
    throw new SearchApiError("INVALID_RESPONSE", "Search temporarily unavailable.");
  }

  return {
    items: data.items,
    nextPageToken: typeof data.nextPageToken === "string" ? data.nextPageToken : null,
  };
}
