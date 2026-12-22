const formatFileSize = (bytes) => {
  if (!Number.isFinite(bytes) || bytes < 0) return "Unknown";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
};

const formatDuration = (seconds) => {
  if (!Number.isFinite(seconds)) return "Unavailable";
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remainingSeconds = total % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(remainingSeconds).padStart(2, "0")}`
    : `${minutes}:${String(remainingSeconds).padStart(2, "0")}`;
};

export function createMediaPlayer({
  video, warmVideo, title, details, error, note, description, descriptionToggle, download, liveEdge,
  preparation, preparationStatus, preparationProgress, pipButton, onPipError = () => {},
  onOpen, onBack, onEnded = () => {}, onWatch = () => {}, onSourceFailure = () => {}, onStarted = () => {},
}) {
  let activeVideo = video;
  let standbyVideo = warmVideo;
  let warmUrl = null;
  let objectUrl = null;
  let currentLocalFile = null;
  let descriptionExpanded = false;
  let remoteItem = null;
  let watchSeconds = 0;
  let lastWatch = null;
  let playback = null;
  let hlsPlayer = null;
  let stallTimer;
  const mediaSession = navigator.mediaSession;
  const audio = document.createElement("audio");
  audio.preload = "auto";
  audio.hidden = true;
  video.parentElement.append(audio);

  function updatePipButton() {
    if (!pipButton) return;
    const inPip = document.pictureInPictureElement === activeVideo;
    pipButton.disabled = !inPip && activeVideo.readyState === 0;
    pipButton.setAttribute("aria-pressed", String(inPip));
    pipButton.textContent = inPip ? "작은 창 닫기" : "작은 창 (PiP)";
  }

  async function togglePip() {
    try {
      if (document.pictureInPictureElement === activeVideo) {
        await document.exitPictureInPicture();
      } else {
        await activeVideo.requestPictureInPicture();
      }
    } catch {
      onPipError("작은 창을 열 수 없습니다. 브라우저의 동영상 메뉴에서 PIP 모드를 사용해 주세요.");
    }
  }

  function clearAudio() {
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
  }

  function failSource() {
    const state = playback;
    if (!state || state.failed) return;
    state.failed = true;
    clearTimeout(stallTimer);
    const position = state.seekTo ?? (state.backgroundAudio ? audio.currentTime : activeVideo.currentTime);
    activeVideo.pause();
    audio.pause();
    hlsPlayer?.stopLoad();
    onSourceFailure({ streamUrl: state.url, position, autoplay: state.shouldPlay });
  }

  function watchBuffer() {
    if (!playback?.shouldPlay || playback.failed || activeVideo.ended ||
      playback.backgroundAudio ||
      (!activeVideo.paused && !activeVideo.seeking && activeVideo.readyState >= 3 &&
        (!playback.audioUrl || (!audio.paused && !audio.seeking && audio.readyState >= 3)))) {
      clearTimeout(stallTimer);
      stallTimer = undefined;
      return;
    }
    stallTimer ??= setTimeout(failSource, playback.live ? 20_000 : 12_000);
  }

  function startVideo(state) {
    const element = activeVideo;
    void element.play().catch((failure) => {
      if (playback !== state || failure.name !== "NotAllowedError") return;
      state.shouldPlay = false;
      watchBuffer();
      note.textContent = "재생 버튼을 눌러 계속 시청하세요.";
    });
  }

  function syncAudio() {
    const state = playback;
    if (!state?.audioUrl || state.failed) return;
    audio.volume = activeVideo.volume;
    audio.muted = activeVideo.muted;
    if (state.backgroundAudio) return;
    const offset = activeVideo.currentTime - audio.currentTime;
    if (audio.readyState && !activeVideo.seeking && !audio.seeking &&
      (Math.abs(offset) > 0.75 || (state.realign && Math.abs(offset) > 0.08))) {
      const end = Number.isFinite(audio.duration) ? audio.duration : Infinity;
      audio.currentTime = Math.min(activeVideo.currentTime, end);
    }
    if (audio.readyState && !activeVideo.seeking) state.realign = false;
    const correction = Math.abs(offset) > 0.08 ? Math.sign(offset) * 0.04 : 0;
    audio.playbackRate = Math.max(0.0625, Math.min(16, activeVideo.playbackRate * (1 + correction)));
    if (!state.shouldPlay || activeVideo.seeking || activeVideo.readyState < 3 || activeVideo.ended) {
      audio.pause();
      return;
    }
    if (audio.ended && activeVideo.duration - activeVideo.currentTime < 0.75) return;
    if (audio.seeking || audio.readyState < 3) {
      if (!activeVideo.paused) {
        state.held = true;
        state.ignorePause = true;
        activeVideo.pause();
      }
      return;
    }
    if (audio.paused && !state.startingAudio) {
      state.startingAudio = true;
      void audio.play().then(() => {
        if (playback !== state) return;
        state.startingAudio = false;
        if (document.hidden) handleVisibility();
        syncPlayback();
      }).catch((failure) => {
        if (playback !== state) return;
        state.startingAudio = false;
        if (failure.name === "NotAllowedError" || failure.name === "NotSupportedError") failSource();
      });
    }
    if (state.held && !audio.paused) {
      state.held = false;
      startVideo(state);
    }
  }

  function syncPlayback(event) {
    if (!playback || playback.failed || (event && event.target !== activeVideo && event.target !== audio)) return;
    const state = playback;
    if (event?.target === activeVideo) {
      if (event.type === "play") { state.shouldPlay = true; state.held = false; }
      if (event.type === "pause") {
        if (state.ignorePause) state.ignorePause = false;
        else if (!state.backgroundAudio) state.shouldPlay = false;
      }
      if (event.type === "seeked") state.realign = true;
      if (event.type === "loadedmetadata" && state.seekTo !== null) {
        activeVideo.currentTime = Math.min(state.seekTo, activeVideo.duration || state.seekTo);
        state.seekTo = null;
      }
    }
    syncAudio();
    watchBuffer();
    if (!state.started && !activeVideo.paused && !activeVideo.seeking && activeVideo.readyState >= 3 &&
      (!state.audioUrl || (!audio.paused && !audio.seeking && audio.readyState >= 3))) {
      state.started = true;
      onStarted(state.url);
    }
  }

  function handleVisibility() {
    const state = playback;
    if (!state?.audioUrl || state.failed) return;
    if (document.hidden && !state.backgroundAudio) {
      if (!state.shouldPlay || audio.paused || audio.ended) return;
      state.backgroundAudio = true;
      audio.playbackRate = activeVideo.playbackRate;
      watchBuffer();
    } else if (!document.hidden && state.backgroundAudio) {
      state.backgroundAudio = false;
      state.realign = true;
      activeVideo.currentTime = audio.currentTime;
      if (state.shouldPlay) startVideo(state);
      syncPlayback();
    }
  }

  function pausePlayback() {
    if (playback) playback.shouldPlay = false;
    activeVideo.pause();
    audio.pause();
    watchBuffer();
  }

  function handleBackgroundEnd() {
    const state = playback;
    if (!state?.backgroundAudio || state.failed) return;
    if (activeVideo.loop) {
      audio.currentTime = 0;
      resumeBackgroundAudio(state);
      return;
    }
    pausePlayback();
    onEnded();
  }

  function resumeBackgroundAudio(state) {
    void audio.play().catch((failure) => {
      if (playback === state && state.shouldPlay && failure.name !== "AbortError") failSource();
    });
  }

  function setMediaSession(label) {
    if (!mediaSession) return;
    mediaSession.metadata = label ? new MediaMetadata({ title: label, artist: "ZAPLAY VIDEO" }) : null;
    mediaSession.setActionHandler("play", label ? () => {
      if (playback?.backgroundAudio) {
        playback.shouldPlay = true;
        resumeBackgroundAudio(playback);
      } else {
        void activeVideo.play().catch(() => {});
      }
    } : null);
    mediaSession.setActionHandler("pause", label ? pausePlayback : null);
  }

  const syncEvents = ["loadedmetadata", "play", "canplay", "playing", "waiting", "seeking", "seeked", "pause", "ended", "timeupdate", "volumechange", "ratechange"];
  const audioEvents = ["loadedmetadata", "canplay", "playing", "waiting", "seeked"];
  for (const name of audioEvents) audio.addEventListener(name, syncPlayback);
  const handleAudioError = () => { if (audio.error && playback?.audioUrl) failSource(); };
  audio.addEventListener("error", handleAudioError);
  audio.addEventListener("ended", handleBackgroundEnd);
  document.addEventListener("visibilitychange", handleVisibility);

  const clearSource = () => {
    playback = null;
    if (liveEdge) liveEdge.hidden = true;
    watchBuffer();
    hlsPlayer?.destroy();
    hlsPlayer = null;
    clearAudio();
    lastWatch = null;
    watchSeconds = 0;
    remoteItem = null;
    activeVideo.pause();
    activeVideo.removeAttribute("src");
    activeVideo.load();
    updatePipButton();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = null;
    currentLocalFile = null;
    setMediaSession(null);
  };

  const clearWarm = () => {
    if (standbyVideo) {
      standbyVideo.pause();
      standbyVideo.removeAttribute("src");
      standbyVideo.load();
    }
    warmUrl = null;
  };
  const playSource = (url, audioUrl, { position = 0, autoplay = true } = {}, hls = false, live = false) => {
    playback = null;
    watchBuffer();
    clearAudio();
    hlsPlayer?.destroy();
    hlsPlayer = null;
    // Keep the already-buffered media element, avoiding a second cold source load.
    // Native fullscreen cannot retain a swapped element; use its existing element there.
    if (!hls && standbyVideo && warmUrl === url && standbyVideo.readyState >= 2 &&
      !document.fullscreenElement && !activeVideo.webkitDisplayingFullscreen &&
      document.pictureInPictureElement !== activeVideo) {
      const previous = activeVideo;
      standbyVideo.volume = previous.volume;
      standbyVideo.muted = previous.muted;
      standbyVideo.playbackRate = previous.playbackRate;
      standbyVideo.loop = previous.loop;
      previous.id = "next-video";
      previous.hidden = true;
      previous.setAttribute("aria-hidden", "true");
      standbyVideo.id = "local-video";
      standbyVideo.hidden = false;
      standbyVideo.removeAttribute("aria-hidden");
      activeVideo = standbyVideo;
      standbyVideo = previous;
      clearWarm();
    } else {
      activeVideo.preload = "auto";
      if (!hls) activeVideo.src = url;
      else { activeVideo.removeAttribute("src"); activeVideo.load(); }
      clearWarm();
    }
    updatePipButton();
    if (live) activeVideo.loop = false;
    playback = { url, audioUrl, live, shouldPlay: autoplay, seekTo: position > 0 ? position : null, realign: true };
    if (audioUrl) audio.src = audioUrl;
    if (hls) {
      const state = playback;
      void import("hls.js").then(({ default: Hls }) => {
        if (playback !== state || state.failed) return;
        if (!Hls.isSupported()) {
          if (!activeVideo.canPlayType("application/vnd.apple.mpegurl")) return failSource();
          activeVideo.src = url;
          if (state.shouldPlay) startVideo(state);
          return;
        }
        hlsPlayer = new Hls({ startPosition: position || -1, maxBufferLength: 24, abrEwmaDefaultEstimate: 1_200_000,
          ...(live ? { liveSyncDurationCount: 3, liveMaxLatencyDurationCount: 8 } : {}) });
        hlsPlayer.on(Hls.Events.ERROR, (_, data) => { if (playback === state && data.fatal) failSource(); });
        hlsPlayer.on(Hls.Events.MANIFEST_PARSED, () => { if (playback === state && state.shouldPlay && !state.failed) startVideo(state); });
        hlsPlayer.loadSource(url);
        hlsPlayer.attachMedia(activeVideo);
      }).catch(() => { if (playback === state) failSource(); });
    } else if (autoplay) startVideo(playback);
    watchBuffer();
  };

  const renderEntries = (entries) => {
    details.replaceChildren(...entries.map(([label, value]) => {
      const field = document.createElement("div");
      field.className = "file-detail";
      const term = document.createElement("dt");
      term.textContent = label;
      const description = document.createElement("dd");
      description.textContent = value;
      field.append(term, description);
      return field;
    }));
  };

  const renderLocalDetails = () => {
    if (!currentLocalFile) return;
    const entries = [
      ["FILE NAME", currentLocalFile.name],
      ["TYPE", currentLocalFile.type || "Unknown"],
      ["SIZE", formatFileSize(currentLocalFile.size)],
    ];
    if (activeVideo.videoWidth && activeVideo.videoHeight) entries.push(["RESOLUTION", `${activeVideo.videoWidth} × ${activeVideo.videoHeight}`]);
    if (Number.isFinite(activeVideo.duration)) entries.push(["DURATION", formatDuration(activeVideo.duration)]);
    renderEntries(entries);
  };

  const setDescription = (value = "") => {
    if (!description || !descriptionToggle) return;
    description.textContent = value;
    description.hidden = !value;
    description.dataset.expanded = descriptionExpanded ? "true" : "false";
    descriptionToggle.hidden = !value;
    descriptionToggle.textContent = descriptionExpanded ? "간략히" : "더보기";
  };

  const showDownload = (visible) => {
    if (!download) return;
    download.hidden = !visible;
  };

  const updatePreparation = ({ status, stage, overallProgress = 0 } = {}) => {
    if (!preparation || !preparationStatus || !preparationProgress) return;
    const progress = Math.max(0, Math.min(100, Number(overallProgress) || 0));
    const isReady = status === "ready" || stage === "ready";
    preparation.hidden = isReady || status === "error";
    preparationProgress.value = isReady ? 100 : progress;
    preparationStatus.dataset.kind = isReady ? "ready" : "processing";
    preparationStatus.textContent = isReady
      ? "READY · 100%"
      : stage === "recovering" ? "재생 연결을 복구하고 있습니다…"
      : `PREPARING VIDEO · ${Math.round(progress)}% · ${(stage || status || "processing").toUpperCase()}`;
  };

  const clearPreparation = () => {
    if (!preparation || !preparationStatus || !preparationProgress) return;
    preparation.hidden = true;
    preparationStatus.textContent = "";
    preparationStatus.dataset.kind = "";
    preparationProgress.value = 0;
  };

  const showError = (message) => {
    error.textContent = message;
    error.hidden = false;
  };

  const openLocal = (file) => {
    clearSource();
    clearWarm();
    clearPreparation();
    currentLocalFile = file;
    objectUrl = URL.createObjectURL(file);
    title.textContent = file.name;
    setMediaSession(file.name);
    note.textContent = "이 파일은 이 기기에서만 재생되며 서버에 업로드되지 않습니다.";
    error.hidden = true;
    activeVideo.src = objectUrl;
    renderLocalDetails();
    descriptionExpanded = false;
    setDescription();
    showDownload(false);
    onOpen();
  };

  const openRemote = ({ streamUrl = null, videoTitle, item = {} }) => {
    clearSource();
    remoteItem = item;
    clearPreparation();
    title.textContent = videoTitle || "Prepared video";
    setMediaSession(title.textContent);
    note.textContent = streamUrl
      ? "영상이 준비되었습니다."
      : "영상을 준비하고 있습니다. 준비가 끝나면 재생됩니다.";
    error.hidden = true;
    const entries = [];
    if (Number.isFinite(item.viewCount)) entries.push(["VIEWS", `조회수 ${new Intl.NumberFormat("ko").format(item.viewCount)}회`]);
    if (item.publishedAt) entries.push(["UPLOAD DATE", new Date(item.publishedAt).toLocaleDateString()]);
    if (Number.isFinite(item.durationSeconds)) entries.push(["DURATION", formatDuration(item.durationSeconds)]);
    renderEntries(entries);
    descriptionExpanded = false;
    setDescription(item.description || "");
    showDownload(Boolean(item.videoId && !item.liveStatus));

    if (streamUrl) {
      // 브라우저가 Range 요청을 직접 보내도록 URL을 src에 연결한다.
      playSource(streamUrl);
    }
    onOpen();
  };

  const handleDescriptionToggle = () => {
    descriptionExpanded = !descriptionExpanded;
    setDescription(description?.textContent || "");
  };

  const handleMetadata = () => renderLocalDetails();
  const handleVideoError = (event) => {
    if (event.target !== activeVideo || !activeVideo.error) return;
    if (playback) failSource();
    else if (currentLocalFile) showError("이 브라우저에서 영상을 재생하지 못했습니다.");
  };
  const handleEnded = (event) => {
    if (event.target !== activeVideo || playback?.backgroundAudio) return;
    if (playback?.live) {
      if (liveEdge) liveEdge.hidden = true;
      note.textContent = "실시간 방송이 종료되었습니다.";
    }
    onEnded();
  };
  const jumpToLive = () => {
    if (!playback?.live || playback.failed || !activeVideo.seekable.length) return;
    const range = activeVideo.seekable;
    activeVideo.currentTime = hlsPlayer?.liveSyncPosition ?? Math.max(range.start(range.length - 1), range.end(range.length - 1) - 1);
    startVideo(playback);
  };
  const resetWatch = () => { lastWatch = null; };
  const handleWatch = (event) => {
    if (event.target !== activeVideo || !remoteItem || activeVideo.paused || activeVideo.seeking) { lastWatch = null; return; }
    const sample = { time: performance.now(), position: activeVideo.currentTime };
    if (lastWatch) {
      const elapsed = (sample.time - lastWatch.time) / 1000;
      const played = (sample.position - lastWatch.position) / (activeVideo.playbackRate || 1);
      if (elapsed > 0 && elapsed < 2 && played > 0 && played < 2) watchSeconds += Math.min(elapsed, played);
    }
    lastWatch = sample;
    if (watchSeconds >= 10) { onWatch(remoteItem, watchSeconds); watchSeconds = 0; }
  };
  const handleExit = () => { clearSource(); clearWarm(); };
  const pipEvents = ["loadedmetadata", "emptied", "enterpictureinpicture", "leavepictureinpicture"];
  for (const element of [video, warmVideo].filter(Boolean)) {
    for (const name of pipEvents) element.addEventListener(name, updatePipButton);
    for (const name of syncEvents) element.addEventListener(name, syncPlayback);
    element.addEventListener("loadedmetadata", handleMetadata);
    element.addEventListener("error", handleVideoError);
    element.addEventListener("ended", handleEnded);
    element.addEventListener("timeupdate", handleWatch);
    element.addEventListener("seeking", resetWatch);
    element.addEventListener("pause", resetWatch);
  }
  descriptionToggle?.addEventListener("click", handleDescriptionToggle);
  pipButton?.addEventListener("click", togglePip);
  liveEdge?.addEventListener("click", jumpToLive);
  window.addEventListener("beforeunload", handleExit);

  return {
    openLocal,
    openRemote,
    clearWarm,
    warm: (url) => {
      if (!standbyVideo || warmUrl === url) return;
      clearWarm();
      warmUrl = url;
      standbyVideo.preload = "auto";
      standbyVideo.src = url;
      standbyVideo.load();
    },
    setRepeat: (value) => { activeVideo.loop = Boolean(value) && !playback?.live; },
    pause: pausePlayback,
    release: () => { clearSource(); clearWarm(); },
    updatePreparation,
    updateRemoteReady: ({ streamUrl, audioUrl, resume, hls, live }) => {
      error.hidden = true;
      updatePreparation({ status: "ready", stage: "ready", overallProgress: 100 });
      note.textContent = live ? "실시간 방송을 시청하고 있습니다." : "영상이 준비되었습니다. 연속재생을 켜면 다음 영상 1개를 미리 준비합니다.";
      if (liveEdge) liveEdge.hidden = !live;
      showDownload(Boolean(remoteItem?.videoId && !live));
      if (streamUrl) {
        playSource(streamUrl, audioUrl, resume, hls, live);
      }
    },
    showError,
    back: () => {
      clearSource();
      clearWarm();
      details.replaceChildren();
      error.hidden = true;
      clearPreparation();
      descriptionExpanded = false;
      setDescription();
      showDownload(false);
      onBack();
    },
    destroy: () => {
      clearSource();
      clearWarm();
      for (const element of [video, warmVideo].filter(Boolean)) {
        for (const name of pipEvents) element.removeEventListener(name, updatePipButton);
        for (const name of syncEvents) element.removeEventListener(name, syncPlayback);
        element.removeEventListener("loadedmetadata", handleMetadata);
        element.removeEventListener("error", handleVideoError);
        element.removeEventListener("ended", handleEnded);
        element.removeEventListener("timeupdate", handleWatch);
        element.removeEventListener("seeking", resetWatch);
        element.removeEventListener("pause", resetWatch);
      }
      for (const name of audioEvents) audio.removeEventListener(name, syncPlayback);
      audio.removeEventListener("error", handleAudioError);
      audio.removeEventListener("ended", handleBackgroundEnd);
      document.removeEventListener("visibilitychange", handleVisibility);
      audio.remove();
      descriptionToggle?.removeEventListener("click", handleDescriptionToggle);
      pipButton?.removeEventListener("click", togglePip);
      liveEdge?.removeEventListener("click", jumpToLive);
      window.removeEventListener("beforeunload", handleExit);
    },
  };
}
