import fs from "node:fs";

export function parseRange(rangeHeader, size) {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match || (!match[1] && !match[2]) || size <= 0) return undefined;

  let start;
  let end;
  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return undefined;
    start = Math.max(size - suffixLength, 0);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return undefined;
  }

  if (start < 0 || start >= size || end < start) return undefined;
  return { start, end: Math.min(end, size - 1) };
}

/** MP4를 메모리에 올리지 않고 전체 또는 요청 범위만 스트리밍한다. */
export function sendRangeFile(req, res, filePath, size, extraHeaders = {}) {
  const range = parseRange(req.headers.range, size);
  res.set({
    "Content-Type": "video/mp4",
    "Accept-Ranges": "bytes",
    ...extraHeaders,
  });

  if (range === undefined) {
    res.status(416).set("Content-Range", `bytes */${size}`).end();
    return;
  }
  if (range) {
    res.status(206).set({
      "Content-Range": `bytes ${range.start}-${range.end}/${size}`,
      "Content-Length": String(range.end - range.start + 1),
    });
    fs.createReadStream(filePath, range).pipe(res);
    return;
  }
  res.status(200).set("Content-Length", String(size));
  fs.createReadStream(filePath).pipe(res);
}
