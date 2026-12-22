import "./styles.css";
import promoImage from "./assets/fastlink-promo.webp?inline";
import starterVideos from "./assets/home-starter.json";
import { loadHomePage, loadLiveFeed } from "./api.js";
import { createSearchController } from "./search-ui.js";
import { createLocalPlayer } from "./local-player.js";
import { createMediaPlayer } from "./media-player.js";
import { buildDownloadUrl, buildPlaybackUrl, prepareMedia, prepareAndWait, prepareDownload, loadVideoDetails } from "./media-api.js";
import { requestDownloadTarget, saveDownload } from "./media-download.js";
import { createNoticeController } from "./notice.js";
import { createLibraryStore, LIBRARY_KEY } from "./library-store.js";
import { createLibraryUI } from "./library-ui.js";
import { createRelatedLoader } from "./recommendations.js";
import { createRecommendationProfile } from "./recommendation-profile.js";
import { createPlaybackSession } from "./playback-session.js";
import { compactCard } from "./video-card.js";

const byId = (id) => document.getElementById(id);
byId("promo-image").src = promoImage;
for (const id of ["close-promo", "dismiss-promo"]) {
  byId(id).addEventListener("click", () => byId("promo-dialog").close());
}
byId("open-promo").addEventListener("click", () => byId("promo-dialog").showModal());
let storage;
try { storage = window.localStorage; } catch {}
const library = createLibraryStore({ storage });
const profile = createRecommendationProfile({ storage });
const AUTOPLAY_KEY = "zaplay-video-autoplay-v1";
let initialAutoplay = true;
try { initialAutoplay = storage?.getItem(AUTOPLAY_KEY) !== "false"; } catch {}
let toastTimer;
const toast = (message) => {
  clearTimeout(toastTimer);
  byId("app-toast").textContent = message;
  byId("app-toast").hidden = false;
  toastTimer = setTimeout(() => { byId("app-toast").hidden = true; }, 5000);
};
let session;
let searchController;
let libraryUI;
let activeView = "home";
let returnView = { name: "home" };
let homeRequest;
let homeItems = [];
let liveItems = [];
const showView = (name, listId) => {
  if (name !== "home") homeRequest?.abort();
  activeView = name;
  if (name !== "player") returnView = { name, listId };
  for (const view of ["home", "search", "player", "library"]) byId(view + "-view").hidden = view !== name;
  for (const item of document.querySelectorAll(".nav-item")) item.classList.remove("active");
  if (name === "home") byId("nav-home").classList.add("active");
  if (name === "library" && (listId === "saved" || listId === "later")) byId("nav-" + listId).classList.add("active");
};
const showSearch = () => {
  session?.stop();
  mediaPlayer.release();
  showView("search");
};
const backFromPlayer = () => {
  if (returnView.name === "home") return showHome();
  session.stop();
  mediaPlayer.release();
  showView(returnView.name, returnView.listId);
};
const mediaPlayer = createMediaPlayer({
  video: byId("local-video"), warmVideo: byId("next-video"), title: byId("player-title"),
  pipButton: byId("player-pip"), onPipError: toast,
  liveEdge: byId("player-live-edge"),
  details: byId("file-details"), error: byId("player-error"), preparation: byId("player-preparation"),
  preparationStatus: byId("player-preparation-status"), preparationProgress: byId("player-preparation-progress"),
  note: byId("player-note"), description: byId("player-description"), descriptionToggle: byId("player-description-toggle"),
  download: byId("player-download"), onOpen: () => showView("player"), onBack: backFromPlayer,
  onEnded: () => { void session.ended(); },
  onSourceFailure: (state) => { void session.recover(state); },
  onStarted: (streamUrl) => session.started(streamUrl),
  onWatch: (item, seconds) => profile.watch(item, seconds),
});
const downloadUrl = (state) => state.downloadUrl || buildDownloadUrl(state.mediaId);
const download = async (item, onProgress) => {
  const target = await requestDownloadTarget(item.title);
  if (target === undefined) return;
  const state = await prepareDownload(item.videoId, { onProgress });
  return saveDownload(downloadUrl(state), item.title, target, { onProgress });
};
const play = (item, options) => session.play(item, {
  candidates: [...(activeView === "home" ? homeItems : searchController.getItems()), ...liveItems], ...options,
});
const queueVideo = (item) => {
  if (!session.snapshot().current) {
    toast("영상을 재생한 뒤 다음에 재생할 영상을 추가해 주세요.");
    return;
  }
  session.enqueue(item);
  toast("재생 대기열에 추가했습니다.");
};
const saveActions = {
  onPlay: play, onSave: (item) => libraryUI.openSave(item), onQueue: queueVideo,
};
const liveRail = byId("live-results");
const liveStatus = byId("live-home-status");
const livePrevious = byId("live-previous");
const liveNext = byId("live-next");
const updateLiveNavigation = () => {
  const max = liveRail.scrollWidth - liveRail.clientWidth;
  byId("live-navigation").hidden = max <= 1;
  livePrevious.disabled = liveRail.scrollLeft <= 1;
  liveNext.disabled = liveRail.scrollLeft >= max - 1;
};
const scrollLive = (direction) => liveRail.scrollBy({
  left: direction * liveRail.clientWidth * .85,
  behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
});
livePrevious.addEventListener("click", () => scrollLive(-1));
liveNext.addEventListener("click", () => scrollLive(1));
liveRail.addEventListener("scroll", updateLiveNavigation, { passive: true });
new ResizeObserver(updateLiveNavigation).observe(liveRail);
liveRail.addEventListener("wheel", (event) => {
  if (event.ctrlKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY) || !event.cancelable) return;
  const max = liveRail.scrollWidth - liveRail.clientWidth;
  if (max <= 1 || (event.deltaY > 0 ? liveRail.scrollLeft >= max - 1 : liveRail.scrollLeft <= 1)) return;
  const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? liveRail.clientWidth : 1;
  event.preventDefault();
  liveRail.scrollLeft += event.deltaY * scale;
}, { passive: false });

let liveRequest;
let liveCheckedAt = 0;
function refreshLive({ force = false } = {}) {
  if (liveRequest || (!force && Date.now() - liveCheckedAt < 3 * 60_000)) return;
  liveRequest = loadLiveFeed().then((items) => {
    liveCheckedAt = Date.now();
    liveItems = unseenHomeItems(items).filter((item) => item.liveStatus === "live");
    liveRail.replaceChildren(...liveItems.map((item) => compactCard(item, { onPlay: play })));
    liveRail.hidden = liveItems.length === 0;
    liveStatus.textContent = liveItems.length ? "" : "현재 찾은 실시간 방송이 없습니다.";
    liveStatus.hidden = liveItems.length > 0;
    updateLiveNavigation();
  }).catch(() => {
    if (!liveItems.length) liveStatus.textContent = "실시간 방송을 불러오지 못했습니다.";
  }).finally(() => { liveRequest = null; });
}
setInterval(() => { if (activeView === "home" && !document.hidden) refreshLive(); }, 60_000);
const getProfile = () => ({
  ...profile.snapshot(), saved: library.snapshot().playlists.flatMap((list) => list.items),
});
const HOME_CACHE_KEY = "zaplay-video-shared-home-v1";
const HOME_BATCH_SIZE = 18;
const HOME_BUFFER_SIZE = HOME_BATCH_SIZE * 3;
const homeStatus = byId("home-status");
const homeRefresh = byId("home-refresh");
const homeResults = byId("home-results");
const homeSentinel = byId("home-sentinel");
const homeMoreStatus = byId("home-more-status");
const homeMoreRetry = byId("home-more-retry");
let homeBuffer = [];
let homeFeedId = "";
let nextHomePage = 0;
let needsHomeBatch = false;

function readHomeCache() {
  try {
    const cached = JSON.parse(storage?.getItem(HOME_CACHE_KEY) || "null");
    if (Array.isArray(cached?.items) && Date.now() - cached.time < 24 * 60 * 60 * 1000) return cached.items;
  } catch {}
  return [];
}

function saveHomeCache() {
  try {
    const items = [...homeItems.slice(0, 24), ...homeBuffer, ...homeItems.slice(24, 48)].filter((item) => !item.liveStatus).slice(0, 78);
    storage?.setItem(HOME_CACHE_KEY, JSON.stringify({ time: Date.now(), items }));
  } catch {}
}

function unseenHomeItems(items, existing = []) {
  const seen = new Set([...profile.snapshot().dismissed, ...existing.map((item) => item.videoId)]);
  return items.filter((item) => {
    if (!item?.videoId || seen.has(item.videoId)) return false;
    seen.add(item.videoId);
    return true;
  });
}

const homeCards = (items) => items.map((item) => compactCard(item, {
  onPlay: play,
  onSave: saveActions.onSave,
  onRemove: () => {
    profile.dismiss(item);
    homeItems = homeItems.filter((entry) => entry.videoId !== item.videoId);
    renderHome();
    if (!homeItems.length) requestHomeBatch();
    toast("이 영상을 추천에서 숨겼습니다.");
  },
  removeLabel: "관심 없음",
}));

function renderHome() {
  homeResults.replaceChildren(...homeCards(homeItems));
}

const homeObserver = new IntersectionObserver((entries) => {
  if (entries.some((entry) => entry.isIntersecting)) requestHomeBatch();
}, { rootMargin: "0px 0px 1600px" });

function observeHomeEnd() {
  homeObserver.unobserve(homeSentinel);
  homeSentinel.hidden = nextHomePage === null && !homeBuffer.length;
  if (!homeSentinel.hidden && activeView === "home") homeObserver.observe(homeSentinel);
}

function appendHomeBatch() {
  homeBuffer = unseenHomeItems(homeBuffer, homeItems);
  const available = homeBuffer.splice(0, HOME_BATCH_SIZE);
  if (!available.length) return false;
  needsHomeBatch = false;
  homeItems.push(...available);
  homeResults.append(...homeCards(available));
  homeMoreStatus.textContent = "";
  homeMoreRetry.hidden = true;
  observeHomeEnd();
  return true;
}

function requestHomeBatch() {
  if (activeView !== "home") return;
  homeObserver.unobserve(homeSentinel);
  homeMoreRetry.hidden = true;
  needsHomeBatch = true;
  if (!appendHomeBatch()) homeMoreStatus.textContent = "추천 영상을 더 불러오는 중…";
  void fillHomeBuffer();
}

async function fillHomeBuffer() {
  if (activeView !== "home" || homeRequest || homeBuffer.length >= HOME_BUFFER_SIZE) return;
  const request = new AbortController();
  homeRequest = request;
  let emptyPages = 0;
  try {
    while (nextHomePage !== null && homeBuffer.length < HOME_BUFFER_SIZE && emptyPages < 5) {
      const page = await loadHomePage(nextHomePage, homeFeedId, request.signal);
      request.signal.throwIfAborted();
      if (page.expired) {
        nextHomePage = 0;
        homeFeedId = "";
        continue;
      }
      homeFeedId = page.feedId;
      nextHomePage = page.nextPage;
      const available = unseenHomeItems(page.items, [...homeItems, ...homeBuffer]);
      emptyPages = available.length ? 0 : emptyPages + 1;
      homeBuffer.push(...available);
      if (needsHomeBatch) appendHomeBatch();
      if (available.length) {
        homeStatus.textContent = "";
        saveHomeCache();
      }
    }
    if (needsHomeBatch) {
      homeMoreStatus.textContent = "새 추천 영상을 찾지 못했습니다.";
      homeMoreRetry.hidden = nextHomePage === null;
    }
  } catch {
    if (!request.signal.aborted && needsHomeBatch) {
      homeMoreStatus.textContent = "다음 추천 영상을 불러오지 못했습니다.";
      homeMoreRetry.hidden = false;
    }
  } finally {
    if (homeRequest === request) homeRequest = null;
  }
}

homeMoreRetry.addEventListener("click", requestHomeBatch);

async function showHome({ refresh = false } = {}) {
  const returning = activeView !== "home";
  if (returning) {
    session.stop();
    mediaPlayer.release();
  }
  showView("home");
  refreshLive({ force: refresh });
  homeRequest?.abort();
  homeRequest = null;
  homeObserver.unobserve(homeSentinel);
  needsHomeBatch = false;
  homeMoreStatus.textContent = "";
  homeMoreRetry.hidden = true;
  homeStatus.textContent = "";
  if (!homeItems.length) {
    const items = unseenHomeItems([...readHomeCache(), ...starterVideos]);
    homeItems = items.slice(0, 24);
    homeBuffer = items.slice(24);
    renderHome();
  }
  if (returning && homeFeedId && !refresh) {
    homeRefresh.disabled = false;
    observeHomeEnd();
    void fillHomeBuffer();
    return;
  }

  const request = new AbortController();
  homeRequest = request;
  homeRefresh.disabled = true;
  if (!homeItems.length) homeStatus.textContent = "추천 영상을 불러오는 중…";
  try {
    const page = await loadHomePage(0, "", request.signal);
    request.signal.throwIfAborted();
    const available = unseenHomeItems(page.items);
    homeFeedId = page.feedId;
    nextHomePage = page.nextPage;
    if (available.length) {
      homeItems = available.slice(0, 24);
      homeBuffer = available.slice(24);
      saveHomeCache();
      renderHome();
    }
    homeStatus.textContent = "";
  } catch {
    if (!request.signal.aborted) homeStatus.textContent = "공통 추천을 불러오지 못했습니다. 새로고침으로 다시 시도해 주세요.";
  } finally {
    if (homeRequest === request) {
      homeRequest = null;
      homeRefresh.disabled = false;
      observeHomeEnd();
      if (!homeStatus.textContent) void fillHomeBuffer();
    }
  }
}
let relatedSignature = "";
let queueSignature = "";
let nextSignature = "";
const renderSaved = () => {
  const item = session?.snapshot().current;
  byId("save-video").setAttribute("aria-pressed", String(Boolean(item && library.contains("saved", item.videoId))));
  byId("save-video").textContent = item && library.contains("saved", item.videoId) ? "♥ 저장됨" : "♡ 저장";
  byId("save-later").setAttribute("aria-pressed", String(Boolean(item && library.contains("later", item.videoId))));
  byId("save-later").textContent = item && library.contains("later", item.videoId) ? "✓ 나중에 보기" : "◷ 나중에 보기";
};
const renderPlayback = (state) => {
  const { current, next, prefetch } = state;
  const live = current?.liveStatus === "live";
  byId("remote-actions").hidden = !current;
  byId("autoplay-control").hidden = !current;
  byId("watch-sidebar").hidden = !current;
  byId("play-next").hidden = !current;
  byId("play-previous").hidden = !current;
  byId("play-previous").disabled = !state.previous;
  byId("play-previous").title = state.previous ? "이전 영상: " + state.previous.title : "이전 영상이 없습니다";
  byId("player-channel").textContent = current ? current.channelTitle || "동영상" : "로컬 동영상";
  byId("video-like-count").textContent = Number.isSafeInteger(current?.likeCount) && current.likeCount >= 0
    ? "👍 좋아요 " + new Intl.NumberFormat("ko").format(current.likeCount) + "개"
    : state.detailsLoading ? "좋아요 수 확인 중…" : "좋아요 수 확인 불가";
  byId("autoplay-next").checked = state.autoplay;
  byId("autoplay-next").disabled = state.repeat && !live;
  byId("repeat-video").hidden = live;
  byId("repeat-video").setAttribute("aria-pressed", String(state.repeat));
  byId("repeat-video").textContent = state.repeat ? "↻ 반복 켜짐" : "↻ 반복 꺼짐";
  byId("play-next").disabled = !next;
  byId("playback-message").textContent = state.message || (state.repeat && !live
    ? "이 영상을 반복합니다. 다음 영상으로 자동 전환하지 않습니다."
    : state.autoplay ? state.playlistName ? "재생목록 끝까지 이어서 재생합니다."
      : !next && !state.relatedLoading ? "새로운 추천 영상이 없으면 같은 영상을 반복하지 않고 멈춥니다."
      : "새로운 추천 영상이 있으면 이어서 재생합니다. 언제든 끌 수 있습니다."
      : "연속재생이 꺼져 있습니다. 영상이 끝나면 멈춥니다.");
  renderSaved();
  byId("up-next-empty").hidden = Boolean(next);
  const nextKey = current?.videoId + ":" + next?.videoId;
  if (nextKey !== nextSignature) {
    nextSignature = nextKey;
    byId("up-next-item").replaceChildren(...(next ? [compactCard(next, { ...saveActions, onPlay: () => { void session.next(); } })] : []));
  }
  const status = byId("next-ready-status");
  status.dataset.kind = prefetch?.status || "";
  status.textContent = !next ? "" : state.repeat && !live ? "반복 중" : !state.autoplay ? "연속재생 꺼짐"
    : prefetch?.status === "ready" ? "재생 준비 완료"
    : prefetch?.status === "error" ? "선택하면 다시 준비"
    : prefetch?.status === "waiting" ? "준비 대기"
    : prefetch ? "미리 준비 중 · " + Math.floor(prefetch.overallProgress || 0) + "%" : "준비 대기";
  const relatedKey = current?.videoId + ":" + state.related.map((item) => item.videoId).join(",");
  if (relatedKey !== relatedSignature) {
    relatedSignature = relatedKey;
    byId("related-items").replaceChildren(...state.related.map((item) => compactCard(item, { ...saveActions, onRemove: (id) => { profile.dismiss(item); session.dismiss(id); } })));
    if (state.related.length) profile.expose(state.related);
  }
  byId("related-status").hidden = state.related.length > 0;
  byId("related-status").textContent = state.relatedLoading ? "관련 영상을 찾고 있습니다…" : "관련 영상이 없습니다. 검색에서 다른 영상을 찾아보세요.";
  byId("queue-panel").hidden = state.queue.length === 0;
  byId("queue-title").textContent = state.playlistName || "재생 대기열";
  byId("queue-count").textContent = state.queue.length + "개 남음";
  const queueKey = current?.videoId + ":" + state.queue.map((item) => item.videoId).join(",");
  if (queueKey !== queueSignature) {
    queueSignature = queueKey;
    byId("queue-items").replaceChildren(...state.queue.map((item) => compactCard(item, {
      onPlay: () => {
        const index = state.queue.findIndex((entry) => entry.videoId === item.videoId);
        void play(item, { items: state.queue.slice(index), name: state.playlistName || "재생 대기열" });
      },
      onSave: saveActions.onSave, onRemove: (id) => session.removeQueued(id), removeLabel: "대기열에서 삭제",
    })));
  }
};
session = createPlaybackSession({
  player: mediaPlayer,
  prepare: (id, options) => options?.promoteOnly ? prepareMedia(id, options) : prepareAndWait(id, options),
  getUrl: buildPlaybackUrl,
  initialAutoplay,
  loadRelated: createRelatedLoader({ getProfile }),
  loadDetails: loadVideoDetails, onChange: renderPlayback,
});
libraryUI = createLibraryUI({
  store: library, toast, onPlay: play, onDownload: download, onQueue: queueVideo,
  onOpen: (id) => { session.stop(); mediaPlayer.release(); showView("library", id); },
  onPlayAll: (list) => { session.setRepeat(false); session.setAutoplay(true); void play(list.items[0], { items: list.items, name: list.name }); },
});
searchController = createSearchController({
  form: byId("search-form"), input: byId("search-input"), button: byId("search-button"),
  hint: byId("search-hint"), status: byId("search-status"), results: byId("search-results"), sentinel: byId("search-sentinel"),
  liveFilter: byId("search-live-only"),
  onPlay: play, onDownload: download, onSave: saveActions.onSave, onQueue: queueVideo,
  onSearch: (query) => { profile.search(query); showSearch(); },
});
const localPlayer = createLocalPlayer({ fileInput: byId("local-file-input"), player: {
  openLocal: (file) => { session.stop(); mediaPlayer.openLocal(file); mediaPlayer.setRepeat(session.snapshot().repeat); },
} });
byId("open-local-button").addEventListener("click", localPlayer.chooseFile);
byId("back-button").addEventListener("click", mediaPlayer.back);
byId("nav-home").addEventListener("click", () => { if (activeView !== "home") void showHome(); });
byId("home-link").addEventListener("click", (event) => { event.preventDefault(); if (activeView !== "home") void showHome(); });
byId("home-refresh").addEventListener("click", () => { void showHome({ refresh: true }); });
byId("autoplay-next").addEventListener("change", (event) => {
  session.setAutoplay(event.target.checked);
  try { storage?.setItem(AUTOPLAY_KEY, String(event.target.checked)); } catch {}
});
byId("player-download").addEventListener("click", async (event) => {
  event.preventDefault();
  const button = event.currentTarget;
  const item = session.snapshot().current;
  if (!item || button.disabled) return;
  button.disabled = true;
  try {
    const onProgress = ({ stage, overallProgress = 0 }) => {
      const label = stage === "saving" || stage === "saved" ? "다운로드 중" : "파일 준비 중";
      button.textContent = `↓ ${label} ${Math.floor(overallProgress)}%`;
    };
    if (await download(item, onProgress)) toast("영상 파일을 저장했습니다.");
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; button.textContent = "↓ 다운로드"; }
});
byId("repeat-video").addEventListener("click", () => session.setRepeat(!session.snapshot().repeat));
byId("play-next").addEventListener("click", () => { void session.next(); });
byId("play-previous").addEventListener("click", () => { void session.previous(); });
byId("stop-playback").addEventListener("click", () => session.halt());
byId("save-to-playlist").addEventListener("click", () => libraryUI.openSave(session.snapshot().current));
const toggleSaved = (id) => {
  const item = session.snapshot().current;
  if (!item) return;
  try { library.setMembership(id, item, !library.contains(id, item.videoId)); } catch (error) { toast(error.message); }
};
byId("save-video").addEventListener("click", () => toggleSaved("saved"));
byId("save-later").addEventListener("click", () => toggleSaved("later"));
library.subscribe(renderSaved);
window.addEventListener("storage", (event) => { if (event.key === LIBRARY_KEY || event.key === null) library.reload(); });
createNoticeController({ content: byId("notice-details"), toggle: byId("notice-toggle") });
renderPlayback(session.snapshot());
if (library.initialWarning) toast(library.initialWarning);
void showHome();
