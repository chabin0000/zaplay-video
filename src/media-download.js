export function sanitizeDownloadFilename(value) {
  const base = String(value || "video")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/_+/g, "_")
    .replace(/[. ]+$/g, "")
    .trim()
    .slice(0, 120) || "video";
  return base.toLowerCase().endsWith(".mp4") ? base : `${base}.mp4`;
}

export function filenameFromDisposition(header) {
  const encoded = /(?:^|;)\s*filename\*=UTF-8''([^;]+)/i.exec(header || "");
  if (encoded) {
    try { return sanitizeDownloadFilename(decodeURIComponent(encoded[1].trim())); } catch {}
  }
  const match = /filename="?([^";]+)"?/i.exec(header || "");
  return match ? sanitizeDownloadFilename(match[1]) : null;
}

export async function requestDownloadTarget(title) {
  if (!window.showSaveFilePicker) return null;
  try {
    return await window.showSaveFilePicker({
      suggestedName: sanitizeDownloadFilename(title),
      types: [{ description: "MP4 video", accept: { "video/mp4": [".mp4"] } }],
    });
  } catch (error) {
    if (error?.name === "AbortError") return undefined;
    // GAS의 cross-origin iframe에서는 파일 선택기가 거부될 수 있다.
    if (error?.name === "SecurityError" || error?.name === "NotAllowedError") return null;
    throw error;
  }
}

export async function saveDownload(url, title, handle = null, { onProgress = () => {} } = {}) {
  const response = await fetch(url);
  if (!response.ok || !response.body) throw new Error("영상을 다운로드하지 못했습니다. 다시 시도해 주세요.");
  const type = response.headers.get("content-type") || "";
  if (/text\/|application\/json/i.test(type)) throw new Error("다운로드 서버가 영상 파일을 반환하지 않았습니다.");
  const filename = filenameFromDisposition(response.headers.get("content-disposition")) || sanitizeDownloadFilename(title);
  // Cross-origin download 속성은 무시될 수 있으며 GAS의 base target은 _top이다.
  // 파일 선택기를 쓸 수 없으면 fetch한 파일의 같은 origin Blob만 클릭한다.
  if (!handle) {
    const maxBytes = 500 * 1024 * 1024;
    const total = Number(response.headers.get("content-length")) || 0;
    if (total > maxBytes) { await response.body.cancel(); throw new Error("다운로드 가능한 영상 크기는 최대 500MiB입니다."); }
    const reader = response.body.getReader();
    const parts = [];
    let received = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > maxBytes) throw new Error("다운로드 가능한 영상 크기는 최대 500MiB입니다.");
        parts.push(value);
        onProgress({ stage: "saving", overallProgress: total ? received / total * 100 : 0 });
      }
    } catch (error) { await reader.cancel().catch(() => {}); throw error; }
    finally { reader.releaseLock(); }
    if (!received || (total && received !== total)) throw new Error("영상 파일 전송이 완료되지 않았습니다. 다시 시도해 주세요.");
    const objectUrl = URL.createObjectURL(new Blob(parts, { type: type || "video/mp4" }));
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = filename;
    link.target = "_self";
    link.hidden = true;
    document.body.append(link);
    link.click();
    link.remove();
    // 브라우저가 파일을 인계받기 전에 URL을 제거하지 않는다.
    const cleanup = setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
    cleanup.unref?.();
    onProgress({ stage: "saved", overallProgress: 100 });
    return filename;
  }
  const writable = await handle.createWritable();
  try {
    await response.body.pipeTo(writable);
  } catch (error) {
    await writable.abort?.();
    throw error;
  }
  return filename;
}
