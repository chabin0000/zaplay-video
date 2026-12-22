export const LIBRARY_KEY = "zaplay-video-library-v1";
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const BUILT_INS = [{ id: "saved", name: "저장한 동영상" }, { id: "later", name: "나중에 볼 동영상" }];
const text = (value, length) => typeof value === "string" ? value.slice(0, length) : "";

export function normalizeVideo(item, { preserveLiveStatus = true } = {}) {
  if (!VIDEO_ID.test(item?.videoId || "")) return null;
  let thumbnail = "";
  try {
    const url = new URL(item.thumbnail);
    if (url.protocol === "https:") thumbnail = url.href;
  } catch {}
  return {
    videoId: item.videoId, title: text(item.title, 300) || "제목 없는 동영상",
    channelTitle: text(item.channelTitle, 150), thumbnail,
    description: text(item.description, 5000), publishedAt: text(item.publishedAt, 40),
    durationSeconds: Number.isFinite(item.durationSeconds) && item.durationSeconds >= 0 ? item.durationSeconds : null,
    ...(preserveLiveStatus && ["live", "upcoming"].includes(item.liveStatus) ? { liveStatus: item.liveStatus } : {}),
    viewCount: Number.isFinite(item.viewCount) && item.viewCount >= 0 ? item.viewCount : null,
    likeCount: Number.isSafeInteger(item.likeCount) && item.likeCount >= 0 ? item.likeCount : null,
    youtubeUrl: `https://www.youtube.com/watch?v=${item.videoId}`,
  };
}

function normalizeLibrary(value) {
  if (value?.version !== 1 || !Array.isArray(value.playlists)) throw new Error("올바른 ZAPLAY 목록 파일이 아닙니다.");
  const seen = new Set();
  const playlists = value.playlists.slice(0, 102).flatMap((list) => {
    if (!list || typeof list.id !== "string" || !/^(saved|later|list-[A-Za-z0-9_-]+)$/.test(list.id) || seen.has(list.id)) return [];
    seen.add(list.id);
    const ids = new Set();
    const items = (Array.isArray(list.items) ? list.items : []).slice(0, 500)
      .map((item) => normalizeVideo(item, { preserveLiveStatus: false })).filter((item) => {
      if (!item || ids.has(item.videoId)) return false;
      ids.add(item.videoId);
      return true;
    });
    return [{ id: list.id, name: text(list.name, 80).trim() || "재생목록", items }];
  });
  for (const builtIn of [...BUILT_INS].reverse()) {
    const existing = playlists.find((list) => list.id === builtIn.id);
    if (existing) existing.name = builtIn.name;
    else playlists.unshift({ ...builtIn, items: [] });
  }
  return { version: 1, playlists };
}

export function createLibraryStore({ storage, key = LIBRARY_KEY, createId = () => crypto.randomUUID() } = {}) {
  let initialWarning = "";
  let state;
  try {
    const value = storage?.getItem(key);
    state = value ? normalizeLibrary(JSON.parse(value)) : normalizeLibrary({ version: 1, playlists: [] });
  } catch {
    initialWarning = "저장 목록을 읽지 못했습니다. 기존 저장 데이터는 덮어쓰지 않았습니다.";
    state = normalizeLibrary({ version: 1, playlists: [] });
  }
  const listeners = new Set();
  const snapshot = () => structuredClone(state);
  const commit = (next) => {
    if (!storage) throw new Error("이 브라우저에서 저장 공간을 사용할 수 없습니다. 목록을 내보내 보관해 주세요.");
    try { storage.setItem(key, JSON.stringify(next)); }
    catch { throw new Error("목록을 저장하지 못했습니다. 브라우저 저장 공간이나 개인정보 설정을 확인해 주세요."); }
    state = next;
    listeners.forEach((listener) => listener(snapshot()));
  };
  const mutate = (operation) => {
    const next = snapshot();
    const result = operation(next);
    commit(next);
    return result;
  };
  const getList = (next, id) => {
    const list = next.playlists.find((entry) => entry.id === id);
    if (!list) throw new Error("재생목록을 찾을 수 없습니다.");
    return list;
  };
  return {
    snapshot, initialWarning,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    contains: (id, videoId) => Boolean(state.playlists.find((list) => list.id === id)?.items.some((item) => item.videoId === videoId)),
    create(name) {
      name = text(name, 80).trim();
      if (!name) throw new Error("재생목록 이름을 입력해 주세요.");
      return mutate((next) => {
        if (next.playlists.length >= 102) throw new Error("재생목록은 최대 100개까지 만들 수 있습니다.");
        const id = `list-${createId()}`;
        next.playlists.push({ id, name, items: [] });
        return id;
      });
    },
    rename(id, name) {
      if (BUILT_INS.some((list) => list.id === id)) throw new Error("기본 목록의 이름은 바꿀 수 없습니다.");
      name = text(name, 80).trim();
      if (!name) throw new Error("재생목록 이름을 입력해 주세요.");
      mutate((next) => { getList(next, id).name = name; });
    },
    removeList(id) {
      if (BUILT_INS.some((list) => list.id === id)) throw new Error("기본 목록은 삭제할 수 없습니다.");
      mutate((next) => { getList(next, id); next.playlists = next.playlists.filter((list) => list.id !== id); });
    },
    setMembership(id, item, enabled) {
      const normalized = normalizeVideo(item, { preserveLiveStatus: false });
      if (!normalized) throw new Error("올바른 영상이 아닙니다.");
      mutate((next) => {
        const list = getList(next, id);
        list.items = list.items.filter((entry) => entry.videoId !== normalized.videoId);
        if (enabled) {
          if (list.items.length >= 500) throw new Error("한 목록에는 최대 500개의 영상을 저장할 수 있습니다.");
          list.items.push(normalized);
        }
      });
    },
    move(id, videoId, offset) {
      mutate((next) => {
        const items = getList(next, id).items;
        const from = items.findIndex((item) => item.videoId === videoId);
        const to = from + offset;
        if (from >= 0 && to >= 0 && to < items.length) [items[from], items[to]] = [items[to], items[from]];
      });
    },
    export: () => JSON.stringify(state, null, 2),
    import(value) {
      const incoming = normalizeLibrary(typeof value === "string" ? JSON.parse(value) : value);
      // Import merges with existing lists; a backup never silently deletes local saves.
      mutate((next) => {
        for (const source of incoming.playlists) {
          let target = next.playlists.find((list) => list.id === source.id);
          if (!target) {
            if (next.playlists.length >= 102) throw new Error("재생목록 개수 제한을 넘는 백업입니다.");
            target = { id: source.id, name: source.name, items: [] };
            next.playlists.push(target);
          }
          const ids = new Set(target.items.map((item) => item.videoId));
          for (const item of source.items) if (!ids.has(item.videoId)) { target.items.push(item); ids.add(item.videoId); }
          if (target.items.length > 500) throw new Error("한 목록의 영상 개수 제한을 넘는 백업입니다.");
        }
      });
    },
    reload() {
      try {
        state = normalizeLibrary(JSON.parse(storage.getItem(key) || '{"version":1,"playlists":[]}'));
        listeners.forEach((listener) => listener(snapshot()));
      } catch { /* A malformed external update must not destroy the current view. */ }
    },
  };
}
