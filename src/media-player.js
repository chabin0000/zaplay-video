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
  video, warmVideo, title, details, error, note, description, descriptionToggle, download,
  preparation, preparationStatus, preparationProgress,
  onOpen, onBack, onEnded = () => {}, onWatch = () => {},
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
  const audio = document.createElement("audio");
  audio.preload = "auto";
  audio.hidden = true;
  video.parentElement.append(audio);

  function clearAudio() {
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
  }

  function syncAudio(event) {
    if ((event && event.target !== activeVideo) || !audio.hasAttribute("src")) return;
    audio.volume = activeVideo.volume;
    audio.muted = activeVideo.muted;
    audio.playbackRate = activeVideo.playbackRate;
    if (activeVideo.paused || activeVideo.seeking || activeVideo.readyState < 3 || activeVideo.ended) audio.pause();
    if (audio.readyState && !activeVideo.seeking && Math.abs(audio.currentTime - activeVideo.currentTime) > 0.3) {
      audio.currentTime = activeVideo.currentTime;
    }
    if (!activeVideo.paused && !activeVideo.seeking && activeVideo.readyState >= 3 && !activeVideo.ended && audio.paused) {
      void audio.play().catch(() => {});
    }
  }

  const syncEvents = ["playing", "waiting", "seeking", "seeked", "pause", "ended", "timeupdate", "volumechange", "ratechange"];
  audio.addEventListener("canplay", () => syncAudio());
  audio.addEventListener("error", () => { if (audio.hasAttribute("src")) showError("오디오를 불러오지 못했습니다."); });

  const clearSource = () => {
    clearAudio();
    lastWatch = null;
    watchSeconds = 0;
    remoteItem = null;
    activeVideo.pause();
    activeVideo.removeAttribute("src");
    activeVideo.load();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = null;
    currentLocalFile = null;
  };

  const clearWarm = () => {
    if (standbyVideo) {
      standbyVideo.pause();
      standbyVideo.removeAttribute("src");
      standbyVideo.load();
    }
    warmUrl = null;
  };
  const playSource = (url, audioUrl) => {
    if (audioUrl) audio.src = audioUrl;
    // Keep the already-buffered media element, avoiding a second cold source load.
    // Native fullscreen cannot retain a swapped element; use its existing element there.
    if (standbyVideo && warmUrl === url && standbyVideo.readyState >= 2 && !document.fullscreenElement && !activeVideo.webkitDisplayingFullscreen) {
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
      activeVideo.src = url;
      clearWarm();
    }
    void activeVideo.play().catch(() => {
      note.textContent = "재생 버튼을 눌러 계속 시청하세요.";
    });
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

  const updateDownload = (url) => {
    if (!download) return;
    download.hidden = !url;
    download.dataset.downloadUrl = url || "";
  };

  const updatePreparation = ({ status, stage, overallProgress = 0 } = {}) => {
    if (!preparation || !preparationStatus || !preparationProgress) return;
    const progress = Math.max(0, Math.min(100, Number(overallProgress) || 0));
    const isReady = status === "ready" || stage === "ready";
    preparation.hidden = isReady;
    preparationProgress.value = isReady ? 100 : progress;
    preparationStatus.dataset.kind = isReady ? "ready" : "processing";
    preparationStatus.textContent = isReady
      ? "READY · 100%"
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
    note.textContent = "이 파일은 이 기기에서만 재생되며 서버에 업로드되지 않습니다.";
    error.hidden = true;
    activeVideo.src = objectUrl;
    renderLocalDetails();
    descriptionExpanded = false;
    setDescription();
    updateDownload(null);
    onOpen();
  };

  const openRemote = ({ streamUrl = null, videoTitle, downloadUrl, item = {} }) => {
    clearSource();
    remoteItem = item;
    clearPreparation();
    title.textContent = videoTitle || "Prepared video";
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
    updateDownload(downloadUrl);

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
  const handleVideoError = (event) => { if (!event?.target || event.target === activeVideo) showError("이 브라우저에서 영상을 재생하지 못했습니다. 다른 영상을 선택하거나 다시 시도해 주세요."); };
  const handleEnded = (event) => { if (event.target === activeVideo) onEnded(); };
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
  for (const element of [video, warmVideo].filter(Boolean)) {
    for (const name of syncEvents) element.addEventListener(name, syncAudio);
    element.addEventListener("loadedmetadata", handleMetadata);
    element.addEventListener("error", handleVideoError);
    element.addEventListener("ended", handleEnded);
    element.addEventListener("timeupdate", handleWatch);
    element.addEventListener("seeking", resetWatch);
    element.addEventListener("pause", resetWatch);
  }
  descriptionToggle?.addEventListener("click", handleDescriptionToggle);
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
    setRepeat: (value) => { activeVideo.loop = Boolean(value); },
    pause: () => activeVideo.pause(),
    release: () => { clearSource(); clearWarm(); },
    updatePreparation,
    updateRemoteReady: ({ streamUrl, audioUrl, downloadUrl }) => {
      updateDownload(downloadUrl);
      updatePreparation({ status: "ready", stage: "ready", overallProgress: 100 });
      note.textContent = "영상이 준비되었습니다. 연속재생을 켜면 다음 영상 1개를 미리 준비합니다.";
      if (streamUrl) {
        playSource(streamUrl, audioUrl);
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
      updateDownload(null);
      onBack();
    },
    destroy: () => {
      clearSource();
      clearWarm();
      for (const element of [video, warmVideo].filter(Boolean)) {
        for (const name of syncEvents) element.removeEventListener(name, syncAudio);
        element.removeEventListener("loadedmetadata", handleMetadata);
        element.removeEventListener("error", handleVideoError);
        element.removeEventListener("ended", handleEnded);
        element.removeEventListener("timeupdate", handleWatch);
        element.removeEventListener("seeking", resetWatch);
        element.removeEventListener("pause", resetWatch);
      }
      descriptionToggle?.removeEventListener("click", handleDescriptionToggle);
      window.removeEventListener("beforeunload", handleExit);
    },
  };
}
