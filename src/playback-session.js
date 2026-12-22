/** Owns playback order and stale-result guards. One speculative server job per session. */
export function createPlaybackSession({ player, prepare, getUrl, loadRelated, loadDetails, initialAutoplay = true, onChange = () => {} }) {
  let current = null;
  let queue = [];
  let related = [];
  let playlistName = "";
  let autoplay = initialAutoplay;
  let repeat = false;
  let ready = false;
  let relatedLoading = false;
  let revision = 0;
  let relatedController = null;
  let relatedPromise = null;
  let speculative = null;
  let prefetchState = null;
  let message = "";
  let detailsLoading = false;
  let activeSource = null;
  let recovery = false;
  let liveRecoveryUsed = false;
  let started = false;
  const history = [];
  const prepared = new Map();
  const attempted = new Set();
  const visited = new Set();
  const nextItem = () => queue[0] || (!playlistName && related.find((item) => !visited.has(item.videoId))) || null;
  const snapshot = () => ({ current, queue: [...queue], related: [...related], playlistName, autoplay, repeat, ready, relatedLoading, detailsLoading, previous: history.at(-1)?.current || null, next: nextItem(), prefetch: prefetchState, message });
  const notify = () => onChange(snapshot());
  const remember = () => {
    if (!current) return;
    history.push({ current, queue: [...queue], playlistName, visited: [...visited] });
    if (history.length > 100) history.shift();
  };

  const request = (item, background, report) => {
    let entry = prepared.get(item.videoId);
    if (entry?.ready && entry.expiresAt <= Date.now()) { prepared.delete(item.videoId); entry = null; }
    if (entry) {
      if (report) entry.listeners.add(report);
      if (!background && entry.background && !entry.ready) {
        entry.background = false;
        // Promote the existing queued job, preserving the single download/poll operation.
        void prepare(item.videoId, { promoteOnly: true }).catch(() => {});
      }
      return entry.promise;
    }
    entry = { background, ready: false, listeners: new Set(report ? [report] : []) };
    entry.promise = Promise.resolve().then(() => prepare(item.videoId, {
      priority: background ? "background" : "foreground",
      onProgress: (state) => entry.listeners.forEach((listener) => listener(state)),
    })).then((state) => {
      // Validate playback URL before admitting a ready result to the client cache.
      getUrl(state);
      entry.ready = true;
      entry.expiresAt = Date.now() + (state.live ? 15_000 : 5 * 60_000);
      return state;
    }).catch((error) => { if (prepared.get(item.videoId) === entry) prepared.delete(item.videoId); throw error; }).finally(() => {
      entry.listeners.clear();
      for (const [id, cached] of prepared) {
        if (prepared.size <= 8) break;
        if (cached.ready && id !== current?.videoId && id !== nextItem()?.videoId) prepared.delete(id);
      }
    });
    prepared.set(item.videoId, entry);
    return entry.promise;
  };

  const useSource = (state, resume) => {
    const streamUrl = getUrl(state);
    activeSource = { streamUrl, audioUrl: state.audioUrl, hls: state.hls, live: state.live, direct: /^[A-Za-z0-9_-]{11}$/.test(state.mediaId || "") };
    current = { ...current, liveStatus: state.live ? "live" : undefined };
    player.updateRemoteReady({ streamUrl, audioUrl: state.audioUrl, resume, hls: state.hls, live: state.live });
    player.setRepeat?.(repeat);
  };

  const showFailure = (error) => {
    message = error?.message || "영상을 재생하지 못했습니다.";
    player.updatePreparation({ status: "error" });
    player.showError(message);
    notify();
  };

  const maybePrefetch = () => {
    // The standby element may now be the selected video's buffer. Preserve it
    // until the foreground player adopts it, even if related metadata arrives first.
    if (current && (!ready || !started)) return;
    const next = nextItem();
    if (!current || !ready || !autoplay || repeat || !next) {
      prefetchState = null;
      player.clearWarm?.();
      notify();
      return;
    }
    if (prefetchState?.videoId === next.videoId) return;
    player.clearWarm?.();
    if (speculative) { prefetchState = { videoId: next.videoId, status: "waiting" }; notify(); return; }
    if (attempted.has(next.videoId) && !prepared.has(next.videoId)) {
      prefetchState = { videoId: next.videoId, status: "error" }; notify(); return;
    }
    const ticket = { videoId: next.videoId };
    speculative = ticket;
    attempted.add(next.videoId);
    prefetchState = { videoId: next.videoId, status: "processing", overallProgress: 0 };
    notify();
    void request(next, true, (state) => {
      if (nextItem()?.videoId !== next.videoId || !current || !autoplay || repeat) return;
      prefetchState = { videoId: next.videoId, ...state };
      notify();
    }).then((state) => {
      if (nextItem()?.videoId !== next.videoId || !current || !autoplay || repeat) return;
      if (!state.hls) player.warm?.(getUrl(state));
      prefetchState = { videoId: next.videoId, status: "ready", overallProgress: 100 };
      notify();
    }).catch(() => {
      if (nextItem()?.videoId === next.videoId) {
        prefetchState = { videoId: next.videoId, status: "error" };
        notify();
      }
    }).finally(() => {
      if (speculative === ticket) speculative = null;
      if (nextItem()?.videoId !== next.videoId) { prefetchState = null; maybePrefetch(); }
    });
  };

  const play = async (item, { items, name, candidates = [] } = {}) => {
    const token = ++revision;
    relatedController?.abort();
    relatedController = new AbortController();
    const signal = relatedController.signal;
    current = item;
    ready = false;
    activeSource = null;
    recovery = false;
    liveRecoveryUsed = false;
    started = false;
    message = "";
    related = [];
    relatedLoading = true;
    detailsLoading = Boolean(loadDetails);
    if (items) {
      const index = items.findIndex((entry) => entry.videoId === item.videoId);
      queue = items.slice(index + 1).filter((entry) => entry.videoId !== item.videoId);
      playlistName = name || "재생목록";
      visited.clear();
      // A finite playlist must end at its last item, without spilling into recommendations.
    }
    visited.add(item.videoId);
    if (visited.size > 200) visited.delete(visited.values().next().value);
    if (prefetchState?.videoId !== item.videoId) player.clearWarm?.();
    prefetchState = null;
    player.openRemote({ videoTitle: item.title, item });
    player.setRepeat?.(repeat);
    notify();
    const context = { visited: [...visited], recent: history.slice(-4).map((frame) => frame.current) };
    relatedPromise = Promise.resolve().then(() => loadRelated(item, candidates, signal, context)).then((items) => {
      if (token !== revision) return;
      related = items;
      relatedLoading = false;
      notify();
      maybePrefetch();
    }).catch((error) => {
      if (token !== revision || error.name === "AbortError") return;
      relatedLoading = false;
      message = "관련 영상을 불러오지 못했습니다. 검색이나 재생목록에서 다음 영상을 골라 주세요.";
      notify();
    });
    try {
      const state = await request(item, false, (state) => {
        if (token === revision) player.updatePreparation(state);
      });
      if (token !== revision) return;
      useSource(state);
      if (Object.hasOwn(state, "likeCount") || !loadDetails) {
        current = { ...current, likeCount: state.likeCount ?? null };
        detailsLoading = false;
      } else {
        void Promise.resolve().then(() => loadDetails(item.videoId, { signal })).then((details) => {
          if (token === revision) current = { ...current, likeCount: details?.likeCount ?? null };
        }).catch(() => {}).finally(() => {
          if (token === revision) { detailsLoading = false; notify(); }
        });
      }
      ready = true;
      notify();
      maybePrefetch();
    } catch (error) {
      if (token !== revision) return;
      detailsLoading = false;
      showFailure(error);
      return false;
    }
  };

  const advance = async () => {
    const next = nextItem();
    if (!current || !next) { message = "재생이 끝났습니다. 다음 영상은 직접 선택해 주세요."; notify(); return; }
    remember();
    if (queue[0]?.videoId === next.videoId) queue.shift();
    await play(next);
  };
  return {
    snapshot,
    started(streamUrl) {
      if (streamUrl !== activeSource?.streamUrl) return;
      started = true;
      liveRecoveryUsed = false;
      maybePrefetch();
    },
    async recover({ streamUrl, position, autoplay }) {
      if (!current || activeSource?.streamUrl !== streamUrl || recovery) return;
      prepared.delete(current.videoId);
      const live = activeSource.live;
      if (!activeSource.direct || (live && liveRecoveryUsed)) {
        ready = false;
        showFailure(new Error("이 기기에서 영상 재생을 이어가지 못했습니다. 원본 링크에서 열 수 있습니다."));
        return;
      }
      const token = revision;
      const signal = relatedController.signal;
      recovery = true;
      liveRecoveryUsed = Boolean(live);
      const fallback = live ? undefined : activeSource.audioUrl || activeSource.hls ? "compatible" : "file";
      ready = false;
      started = false;
      prefetchState = null;
      player.clearWarm?.();
      player.updatePreparation({ status: "processing", stage: "recovering" });
      notify();
      try {
        const state = await prepare(current.videoId, { fallback, signal, onProgress: (state) => {
          if (token === revision) player.updatePreparation(state);
        } });
        if (token !== revision) return;
        useSource(state, { position: live ? 0 : position, autoplay });
        ready = true;
        notify();
      } catch (error) {
        if (token === revision) showFailure(error);
      } finally {
        if (token === revision) recovery = false;
      }
    },
    play(item, options) {
      if (item.videoId !== current?.videoId) remember();
      if (!options?.items) { queue = []; playlistName = ""; visited.clear(); }
      else {
        const index = options.items.findIndex((entry) => entry.videoId === item.videoId);
        for (let i = 0; i < index; i++) history.push({ current: options.items[i], queue: options.items.slice(i + 1), playlistName: options.name || "재생목록", visited: options.items.slice(0, i + 1).map((entry) => entry.videoId) });
        if (history.length > 100) history.splice(0, history.length - 100);
      }
      return play(item, options);
    },
    next() { return advance(); },
    previous() {
      const frame = history.pop();
      if (!current || !frame) return;
      const leaving = current;
      queue = [leaving, ...frame.queue.filter((item) => item.videoId !== leaving.videoId && item.videoId !== frame.current.videoId)];
      playlistName = frame.playlistName;
      visited.clear(); frame.visited.forEach((id) => visited.add(id));
      return play(frame.current);
    },
    async ended() {
      if (!current || !autoplay || (repeat && !activeSource?.live) || !ready) return;
      const token = revision;
      if (relatedLoading && !queue.length) await relatedPromise;
      if (token !== revision || !current || !autoplay || (repeat && !activeSource?.live) || !ready) return;
      return advance();
    },
    setAutoplay(value) { autoplay = Boolean(value); notify(); maybePrefetch(); },
    setRepeat(value) { repeat = Boolean(value); player.setRepeat?.(repeat); notify(); maybePrefetch(); },
    enqueue(item) {
      if (item.videoId === current?.videoId || queue.some((entry) => entry.videoId === item.videoId)) return;
      queue.push(item); notify(); maybePrefetch();
    },
    removeQueued(videoId) { queue = queue.filter((item) => item.videoId !== videoId); prefetchState = null; notify(); maybePrefetch(); },
    dismiss(videoId) { related = related.filter((item) => item.videoId !== videoId); prefetchState = null; notify(); maybePrefetch(); },
    halt() {
      if (!ready) { ++revision; relatedController?.abort(); }
      autoplay = false; player.pause?.(); player.clearWarm?.(); prefetchState = null;
      message = "재생을 멈췄습니다."; notify();
    },
    stop() {
      ++revision; relatedController?.abort(); current = null; queue = []; related = []; visited.clear();
      history.length = 0; detailsLoading = false;
      playlistName = ""; ready = false; relatedLoading = false; prefetchState = null; message = ""; player.clearWarm?.(); notify();
    },
  };
}
