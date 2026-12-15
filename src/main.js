import "./styles.css";
import starterVideos from "./assets/home-starter.json";
import { createSearchController } from "./search-ui.js";
import { createLocalPlayer } from "./local-player.js";
import { createMediaPlayer } from "./media-player.js";
import { buildDownloadUrl, buildPlaybackUrl, prepareMedia, prepareAndWait, prepareDownload, loadVideoDetails } from "./media-api.js";
import { requestDownloadTarget, saveDownload } from "./media-download.js";
import { createNoticeController } from "./notice.js";
import { createLibraryStore, LIBRARY_KEY } from "./library-store.js";
import { createLibraryUI } from "./library-ui.js";
import { createHomeLoader, createRelatedLoader, rankHome } from "./recommendations.js";
import { createRecommendationProfile } from "./recommendation-profile.js";
import { createPlaybackSession } from "./playback-session.js";
import { compactCard } from "./video-card.js";

const byId = (id) => document.getElementById(id);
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
let homeRotation = 0;
let homePage = 0;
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
  details: byId("file-details"), error: byId("player-error"), preparation: byId("player-preparation"),
  preparationStatus: byId("player-preparation-status"), preparationProgress: byId("player-preparation-progress"),
  note: byId("player-note"), description: byId("player-description"), descriptionToggle: byId("player-description-toggle"),
  download: byId("player-download"), onOpen: () => showView("player"), onBack: backFromPlayer,
  onEnded: () => { void session.ended(); },
  onWatch: (item, seconds) => profile.watch(item, seconds),
});
const downloadUrl = (state) => state.downloadUrl || buildDownloadUrl(state.mediaId);
const download = async (item, onProgress) => {
  const target = await requestDownloadTarget(item.title);
  if (target === undefined) return;
  const state = await prepareDownload(item.videoId, { onProgress });
  await saveDownload(downloadUrl(state), item.title, target, { onProgress });
};
const play = (item, options) => session.play(item, {
  candidates: activeView === "home" ? homeItems : searchController.getItems(), ...options,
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
const getProfile = () => ({
  ...profile.snapshot(), saved: library.snapshot().playlists.flatMap((list) => list.items),
});
const loadHome = createHomeLoader();
const HOME_CACHE_KEY = "zaplay-video-home-cache-v1";
function readHomeCache() {
  try {
    const cached = JSON.parse(storage?.getItem(HOME_CACHE_KEY) || "null");
    if (Array.isArray(cached?.items) && Date.now() - cached.time < 24 * 60 * 60 * 1000) return cached.items;
  } catch {}
  return [];
}
const homeCards = (items) => items.map((item) => compactCard(item, {
    onPlay: play,
    onSave: saveActions.onSave,
    onRemove: () => {
      profile.dismiss(item);
      homeItems = homeItems.filter((entry) => entry.videoId !== item.videoId);
      renderHome();
      if (!homeItems.length) byId("home-status").textContent = "새로고침을 눌러 다른 영상을 찾아보세요.";
      toast("이 영상을 추천에서 숨겼습니다.");
    },
    removeLabel: "관심 없음",
}));
const renderHome = () => {
  byId("home-results").replaceChildren(...homeCards(homeItems));
};
const homeSentinel = byId("home-sentinel");
const homeMoreStatus = byId("home-more-status");
const homeMoreRetry = byId("home-more-retry");
const HOME_BATCH_SIZE = 18;
const HOME_BUFFER_SIZE = HOME_BATCH_SIZE * 3;
let homeBuffer = [];
let needsHomeBatch = false;
const homeObserver = new IntersectionObserver((entries) => {
  if (entries.some((entry) => entry.isIntersecting)) requestHomeBatch();
}, { rootMargin: "0px 0px 1600px" });
function observeHomeEnd() {
  homeObserver.unobserve(homeSentinel);
  homeSentinel.hidden = !homeItems.length;
  if (homeItems.length && activeView === "home") homeObserver.observe(homeSentinel);
}
function saveHomeCache() {
  try {
    const items = [...homeItems.slice(0, 24), ...homeBuffer, ...homeItems.slice(24, 48)].slice(0, 78);
    storage?.setItem(HOME_CACHE_KEY, JSON.stringify({ time: Date.now(), items }));
  } catch {}
}
function appendHomeBatch() {
  const dismissed = new Set(profile.snapshot().dismissed);
  homeBuffer = homeBuffer.filter((item) => !dismissed.has(item.videoId));
  const available = homeBuffer.splice(0, HOME_BATCH_SIZE);
  if (!available.length) return false;
  needsHomeBatch = false;
  homeItems.push(...available);
  byId("home-results").append(...homeCards(available));
  homeMoreStatus.textContent = "";
  homeMoreRetry.hidden = true;
  observeHomeEnd();
  return true;
}
function requestHomeBatch() {
  if (activeView !== "home" || !homeItems.length) return;
  homeObserver.unobserve(homeSentinel);
  needsHomeBatch = true;
  homeMoreRetry.hidden = true;
  if (!appendHomeBatch()) homeMoreStatus.textContent = "추천 영상을 더 불러오는 중…";
  void fillHomeBuffer();
}
async function fillHomeBuffer() {
  if (activeView !== "home" || homeRequest || homeBuffer.length >= HOME_BUFFER_SIZE) return;
  const request = new AbortController();
  homeRequest = request;
  let emptyPages = 0;
  try {
    while (homeBuffer.length < HOME_BUFFER_SIZE && emptyPages < 5) {
      const { items, failed } = await loadHome(getProfile(), request.signal, {
        rotation: homeRotation, page: homePage + 1, limit: HOME_BATCH_SIZE * 2,
        exclude: [...homeItems, ...homeBuffer].map((item) => item.videoId),
      });
      request.signal.throwIfAborted();
      if (!items.length && failed) throw new Error("Search unavailable");
      homePage++;
      const dismissed = new Set(profile.snapshot().dismissed);
      const available = items.filter((item) => !dismissed.has(item.videoId));
      emptyPages = available.length ? 0 : emptyPages + 1;
      homeBuffer.push(...available);
      if (needsHomeBatch) appendHomeBatch();
      if (available.length) saveHomeCache();
    }
    if (needsHomeBatch) {
      homeMoreStatus.textContent = "새 추천 영상을 찾지 못했습니다.";
      homeMoreRetry.hidden = false;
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
  homeRequest?.abort();
  homeObserver.unobserve(homeSentinel);
  needsHomeBatch = false;
  homeMoreStatus.textContent = "";
  homeMoreRetry.hidden = true;
  const request = new AbortController();
  homeRequest = request;
  if (refresh) homeRotation++;
  const status = byId("home-status");
  const refreshButton = byId("home-refresh");
  const snapshot = getProfile();
  const hasActivity = snapshot.history.length || snapshot.searches.length || snapshot.saved.length || snapshot.dismissed.length;
  if (!homeItems.length) {
    const candidates = [...readHomeCache(), ...starterVideos];
    homeItems = rankHome(candidates, snapshot);
    const used = new Set([...snapshot.dismissed, ...homeItems.map((item) => item.videoId)]);
    homeBuffer = candidates.filter((item) => {
      if (!item?.videoId || used.has(item.videoId)) return false;
      used.add(item.videoId);
      return true;
    }).slice(0, HOME_BUFFER_SIZE);
    renderHome();
  }
  byId("home-description").textContent ||= "다양한 주제의 추천 영상";
  if (!refresh && homeItems.length) {
    if (returning && hasActivity) homeBuffer = [];
    refreshButton.disabled = false;
    status.textContent = "";
    homeRequest = null;
    observeHomeEnd();
    void fillHomeBuffer();
    return;
  }
  refreshButton.disabled = true;
  status.textContent = homeItems.length ? "" : "추천 영상을 불러오는 중…";
  try {
    const { items, personalized, failed } = await loadHome(snapshot, request.signal, {
      rotation: homeRotation, candidates: searchController.getItems().slice(0, 30),
    });
    if (request.signal.aborted) return;
    const dismissed = new Set(profile.snapshot().dismissed);
    const available = items.filter((item) => !dismissed.has(item.videoId));
    if (available.length) {
      homeItems = available;
      homeBuffer = [];
      homePage = 0;
      saveHomeCache();
      renderHome();
    }
    byId("home-description").textContent = personalized
      ? "시청 기록, 최근 검색, 저장한 영상에서 고른 추천입니다."
      : "다양한 주제의 영상입니다. 시청하거나 저장하면 추천이 달라집니다.";
    status.textContent = homeItems.length ? "" : failed ? "추천 영상을 불러오지 못했습니다. 새로고침으로 다시 시도해 주세요."
      : "표시할 추천 영상이 없습니다. 검색에서 보고 싶은 영상을 찾아보세요.";
  } catch {
    if (!request.signal.aborted && !homeItems.length) status.textContent = "추천 영상을 불러오지 못했습니다. 새로고침으로 다시 시도해 주세요.";
  } finally {
    if (homeRequest === request) {
      homeRequest = null;
      refreshButton.disabled = false;
      observeHomeEnd();
      void fillHomeBuffer();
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
  byId("autoplay-next").disabled = state.repeat;
  byId("repeat-video").setAttribute("aria-pressed", String(state.repeat));
  byId("repeat-video").textContent = state.repeat ? "↻ 반복 켜짐" : "↻ 반복 꺼짐";
  byId("play-next").disabled = !next;
  byId("playback-message").textContent = state.message || (state.repeat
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
  status.textContent = !next ? "" : state.repeat ? "반복 중" : !state.autoplay ? "연속재생 꺼짐"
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
  prepare: (id, options) => options?.promoteOnly ? prepareMedia(id) : prepareAndWait(id, options),
  getUrl: buildPlaybackUrl, getDownloadUrl: downloadUrl,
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
    const target = await requestDownloadTarget(item.title);
    if (target === undefined) return;
    const onProgress = (state) => { button.textContent = "↓ 다운로드 중 " + Math.floor(state.overallProgress) + "%"; };
    const state = await prepareDownload(item.videoId, { onProgress });
    await saveDownload(downloadUrl(state), item.title, target, { onProgress });
    toast("영상 파일을 저장했습니다.");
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
