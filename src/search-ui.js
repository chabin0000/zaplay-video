import { searchVideos } from "./api.js";

const formatPublishedDate = (value) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Published date unavailable";
  return new Intl.DateTimeFormat("en", {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(date);
};

const makeTextElement = (tag, className, text) => {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
};

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  const total = Math.floor(seconds);
  const minutes = Math.floor(total / 60);
  const tail = String(total % 60).padStart(2, "0");
  return minutes >= 60
    ? `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${tail}`
    : `${minutes}:${tail}`;
}

export function appendThumbnailBadge(thumbnail, item) {
  const live = item.liveStatus === "live";
  const label = live ? "실시간" : item.liveStatus === "upcoming" ? "방송 예정" : formatDuration(item.durationSeconds);
  if (label) thumbnail.append(makeTextElement("span", live ? "duration-badge live-badge" : "duration-badge", label));
}

export function createResultItem(item, { onPlay, onSave, onQueue, onDownload } = {}) {
  const article = document.createElement("article");
  article.className = "result-card";

  const thumbnailFrame = document.createElement(onPlay ? "button" : "div");
  thumbnailFrame.className = "thumbnail-frame";
  if (onPlay) {
    thumbnailFrame.type = "button";
    thumbnailFrame.setAttribute("aria-label", `${item.title} 재생`);
    thumbnailFrame.addEventListener("click", () => onPlay(item));
  }
  const placeholder = makeTextElement("span", "thumbnail-placeholder", "NO PREVIEW");
  thumbnailFrame.append(placeholder);

  if (item.thumbnail) {
    const image = document.createElement("img");
    image.src = item.thumbnail;
    image.alt = "";
    image.loading = "lazy";
    image.addEventListener("load", () => placeholder.remove(), { once: true });
    image.addEventListener("error", () => image.remove(), { once: true });
    thumbnailFrame.append(image);
  }
  appendThumbnailBadge(thumbnailFrame, item);

  const content = document.createElement("div");
  content.className = "result-content";
  content.append(
    makeTextElement("h2", "result-title", item.title || "Untitled video"),
    makeTextElement("p", "result-channel", item.channelTitle || "Unknown channel"),
  );
  if (item.publishedAt) content.append(makeTextElement("time", "result-date", formatPublishedDate(item.publishedAt)));

  const link = document.createElement("a");
  link.className = "youtube-link";
  link.href = item.youtubeUrl;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = "OPEN ON YOUTUBE ↗";
  const actions = makeTextElement("div", "result-actions", "");
  for (const [label, callback] of [["▶ 재생", onPlay], ["♡ 저장", onSave], ["다음에 재생", onQueue],
    ["↓ DOWNLOAD", item.liveStatus ? null : onDownload]]) {
    if (!callback) continue;
    const action = makeTextElement("button", "media-button", label);
    action.type = "button";
    action.addEventListener("click", async () => {
      if (callback !== onDownload) return callback(item);
      action.disabled = true;
      try {
        await callback(item, ({ overallProgress }) => {
          action.textContent = `↓ 준비 중 ${Math.floor(overallProgress || 0)}%`;
        });
      } catch (error) {
        action.title = error.message;
        action.textContent = "다시 다운로드";
      } finally {
        action.disabled = false;
        if (action.textContent !== "다시 다운로드") action.textContent = label;
      }
    });
    actions.append(action);
  }
  actions.append(link);
  content.append(actions);

  article.append(thumbnailFrame, content);
  return article;
}

export function createSearchController({ form, input, button, hint, status, results, sentinel, liveFilter, onPlay, onSave, onQueue, onDownload, onSearch }) {
  let activeController = null;
  let activeQuery = "";
  let liveOnly = false;
  let nextPageToken = null;
  let isLoading = false;
  const seenVideoIds = new Set();
  let currentItems = [];

  const setStatus = (message, kind = "default") => {
    status.hidden = false;
    status.dataset.kind = kind;
    status.innerHTML = "";
    const icon = makeTextElement("span", "status-icon", kind === "loading" ? "···" : kind === "error" ? "!" : "⌕");
    icon.setAttribute("aria-hidden", "true");
    status.append(icon, makeTextElement("p", "", message));
  };

  const renderResults = (items, append = false) => {
    const uniqueItems = items.filter((item) => {
      if (!item.videoId || seenVideoIds.has(item.videoId)) return false;
      seenVideoIds.add(item.videoId);
      return true;
    });
    currentItems = append ? [...currentItems, ...uniqueItems] : uniqueItems;
    const cards = uniqueItems.map((item) => createResultItem(item, { onPlay, onSave, onQueue, onDownload }));
    if (append) results.append(...cards);
    else results.replaceChildren(...cards);
    status.hidden = results.children.length > 0;
    if (results.children.length === 0) setStatus(liveOnly ? "진행 중인 실시간 방송을 찾지 못했습니다." : "검색 결과가 없습니다.", "empty");
  };

  const updateSentinel = (message = "") => {
    sentinel.textContent = message;
    sentinel.hidden = !nextPageToken && !message;
  };

  const loadNextPage = async () => {
    if (isLoading || !activeController || !nextPageToken) return;
    const controller = activeController;
    const pageToken = nextPageToken;
    isLoading = true;
    updateSentinel("Loading more videos...");

    try {
      const page = await searchVideos(activeQuery, controller.signal, pageToken, { liveOnly });
      if (controller !== activeController) return;
      nextPageToken = page.nextPageToken;
      renderResults(page.items, true);
      updateSentinel();
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      if (controller !== activeController) return;
      nextPageToken = null;
      updateSentinel(error.message || "Could not load more videos.");
    } finally {
      if (controller === activeController) isLoading = false;
    }
  };

  const observer = new IntersectionObserver(
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void loadNextPage();
    },
    { rootMargin: "500px 0px" },
  );
  observer.observe(sentinel);

  const runSearch = async (query) => {
    if (!query) {
      hint.textContent = "Enter a search term.";
      input.setAttribute("aria-invalid", "true");
      input.focus();
      return;
    }

    hint.textContent = "";
    onSearch?.(query);
    input.removeAttribute("aria-invalid");
    activeController?.abort();
    activeController = new AbortController();
    const currentController = activeController;
    activeQuery = query;
    if (liveFilter) liveFilter.hidden = false;
    nextPageToken = null;
    isLoading = true;
    seenVideoIds.clear();
    currentItems = [];
    button.disabled = true;
    input.setAttribute("aria-busy", "true");
    results.replaceChildren();
    updateSentinel();
    setStatus("Searching videos...", "loading");

    try {
      const page = await searchVideos(query, currentController.signal, "", { liveOnly });
      if (currentController !== activeController) return;
      nextPageToken = page.nextPageToken;
      renderResults(page.items);
      updateSentinel();
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      if (currentController !== activeController) return;
      setStatus(error.message || "Search temporarily unavailable.", "error");
    } finally {
      if (currentController === activeController) {
        isLoading = false;
        button.disabled = false;
        input.removeAttribute("aria-busy");
      }
    }
  };

  const submit = (event) => {
    event.preventDefault();
    return runSearch(input.value.trim());
  };
  const toggleLive = () => {
    liveOnly = !liveOnly;
    liveFilter.setAttribute("aria-pressed", String(liveOnly));
    void runSearch(activeQuery);
  };
  liveFilter?.addEventListener("click", toggleLive);
  form.addEventListener("submit", submit);
  input.addEventListener("input", () => {
    if (input.value.trim()) {
      hint.textContent = "";
      input.removeAttribute("aria-invalid");
    }
  });

  return {
    focus: () => input.focus(),
    getItems: () => [...currentItems],
    destroy: () => {
      activeController?.abort();
      observer.disconnect();
      liveFilter?.removeEventListener("click", toggleLive);
      form.removeEventListener("submit", submit);
    },
  };
}
