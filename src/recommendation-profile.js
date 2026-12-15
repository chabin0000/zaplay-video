import { normalizeVideo } from "./library-store.js";

export const RECOMMENDATION_KEY = "zaplay-video-recommendations-v1";
const validId = (id) => typeof id === "string" && /^[A-Za-z0-9_-]{11}$/.test(id);
const ids = (values, limit) => [...new Set(Array.isArray(values) ? values.filter(validId) : [])].slice(0, limit);
const searchKey = (query) => query.toLowerCase().replace(/\s+/g, " ").trim();
export function createRecommendationProfile({ storage, now = Date.now } = {}) {
  let state = { history: [], dismissed: [], exposed: [], searches: [], hiddenVideos: [] };
  const pending = new Map();
  try {
    const data = JSON.parse(storage?.getItem(RECOMMENDATION_KEY) || "null");
    if (data?.version === 1) state = {
      history: (Array.isArray(data.history) ? data.history : []).slice(0, 80).flatMap((entry) => {
        const item = normalizeVideo(entry);
        return item && Number.isFinite(entry.seconds) && entry.seconds >= 10
          ? [{ ...item, seconds: Math.min(3600, entry.seconds), watchedAt: Number(entry.watchedAt) || 0 }] : [];
      }), dismissed: ids(data.dismissed, 100), exposed: ids(data.exposed, 120),
      searches: (Array.isArray(data.searches) ? data.searches : []).slice(0, 30).filter((entry) =>
        typeof entry?.query === "string" && entry.query.length <= 100 && searchKey(entry.query) &&
        Number.isFinite(entry.searchedAt) && Number.isInteger(entry.count) && entry.count > 0),
      hiddenVideos: (Array.isArray(data.hiddenVideos) ? data.hiddenVideos : []).slice(0, 30)
        .map(normalizeVideo).filter(Boolean),
    };
  } catch { /* Storage restrictions must not interrupt playback. */ }
  const persist = () => { try { storage?.setItem(RECOMMENDATION_KEY, JSON.stringify({ version: 1, ...state })); } catch {} };
  return {
    snapshot: () => structuredClone(state),
    watch(raw, seconds) {
      const item = normalizeVideo(raw);
      if (!item || !Number.isFinite(seconds) || seconds <= 0) return;
      const previous = state.history.find((entry) => entry.videoId === item.videoId);
      const total = Math.min(3600, (previous?.seconds || pending.get(item.videoId) || 0) + seconds);
      if (total < 10) { pending.set(item.videoId, total); if (pending.size > 80) pending.delete(pending.keys().next().value); return; }
      pending.delete(item.videoId);
      state.history = [{ ...item, seconds: total, watchedAt: now() }, ...state.history.filter((entry) => entry.videoId !== item.videoId)].slice(0, 80);
      persist();
    },
    search(query) {
      const text = query.trim().slice(0, 100);
      const key = searchKey(text);
      if (!key) return;
      const previous = state.searches.find((entry) => searchKey(entry.query) === key);
      state.searches = [{ query: text, searchedAt: now(), count: Math.min(5, (previous?.count || 0) + 1) },
        ...state.searches.filter((entry) => searchKey(entry.query) !== key)].slice(0, 30);
      persist();
    },
    dismiss(video) {
      const item = normalizeVideo(video);
      const id = item?.videoId ?? video;
      if (!validId(id)) return;
      state.dismissed = ids([id, ...state.dismissed], 100);
      if (item) state.hiddenVideos = [item, ...state.hiddenVideos.filter((entry) => entry.videoId !== id)].slice(0, 30);
      persist();
    },
    expose(items) { state.exposed = ids([...items.map((item) => item.videoId), ...state.exposed], 120); persist(); },
  };
}
