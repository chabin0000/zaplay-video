import { promises as fs } from "node:fs";
import path from "node:path";

// 이전 버전과의 import 호환을 위해 남겨 둔 값이다. 정상 cache의 삭제 기준으로는 사용하지 않는다.
export const CACHE_TTL = 2 * 60 * 60 * 1000;
export const MAX_CACHE_SIZE = 10 * 1024 * 1024 * 1024;
export const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
export const CLEANUP_INTERVAL = 10 * 60 * 1000;

export class CacheManager {
  constructor({
    cacheDir,
    ttlMs = CACHE_TTL,
    maxSize = MAX_CACHE_SIZE,
    maxSingleFileSize = MAX_FILE_BYTES,
    now = () => Date.now(),
  }) {
    this.cacheDir = cacheDir;
    this.indexPath = path.join(cacheDir, "cache-index.json");
    this.ttlMs = ttlMs;
    this.maxSize = maxSize;
    this.maxSingleFileSize = maxSingleFileSize;
    this.now = now;
    this.entriesById = new Map();
    this.entriesByVideoId = new Map();
    this.saveQueue = Promise.resolve();
  }

  async init() {
    await fs.mkdir(this.cacheDir, { recursive: true });
    try {
      const entries = JSON.parse(await fs.readFile(this.indexPath, "utf8"));
      if (!Array.isArray(entries)) throw new SyntaxError("cache index must be an array");
      for (const entry of entries) {
        try {
          const stat = await fs.stat(entry.filePath);
          if (!stat.isFile()) continue;
          if (!entry?.mediaId || !entry?.videoId || typeof entry.filePath !== "string") continue;
          const normalized = {
            ...entry,
            size: stat.size,
            createdAt: Number.isFinite(entry.createdAt) ? entry.createdAt : this.now(),
            lastAccess: Number.isFinite(entry.lastAccess) ? entry.lastAccess : this.now(),
          };
          this.entriesById.set(normalized.mediaId, normalized);
          this.entriesByVideoId.set(normalized.videoId, normalized);
        } catch {
          // 인덱스만 남은 항목은 시작 시 무시한다.
        }
      }
    } catch (error) {
      if (error.code === "ENOENT") {
        // 새 cache directory는 빈 index로 시작한다.
      } else if (error.name === "SyntaxError") {
        // 깨진 index를 보존해 나중에 조사할 수 있게 하고, 정상 MP4에는 손대지 않는다.
        const backupPath = path.join(this.cacheDir, `cache-index.corrupt-${Date.now()}-${process.pid}.json`);
        await fs.rename(this.indexPath, backupPath).catch(() => {});
      } else {
        throw error;
      }
    }
    await this.cleanup();
  }

  getByMediaId(mediaId) {
    return this.entriesById.get(mediaId) ?? null;
  }

  getByVideoId(videoId) {
    return this.entriesByVideoId.get(videoId) ?? null;
  }

  async add({ mediaId, videoId, filePath, title, duration = null }) {
    const stat = await fs.stat(filePath);
    if (stat.size > this.maxSingleFileSize) {
      await fs.rm(filePath, { force: true });
      const error = new Error("Prepared file exceeds the 2 GB limit.");
      error.code = "MEDIA_FILE_TOO_LARGE";
      throw error;
    }
    const timestamp = this.now();
    const entry = {
      mediaId,
      videoId,
      filePath,
      title: title || "video",
      duration: Number.isFinite(duration) ? duration : null,
      size: stat.size,
      createdAt: timestamp,
      lastAccess: timestamp,
    };
    this.entriesById.set(mediaId, entry);
    this.entriesByVideoId.set(videoId, entry);
    await this.cleanup();
    await this.#save();
    return entry;
  }

  async touch(mediaId) {
    const entry = this.getByMediaId(mediaId);
    if (!entry) return null;
    entry.lastAccess = this.now();
    await this.#save();
    return entry;
  }

  async cleanup() {
    let remaining = [...this.entriesById.values()];
    let total = remaining.reduce((sum, entry) => sum + entry.size, 0);
    remaining = remaining.sort((a, b) => a.lastAccess - b.lastAccess);
    for (const entry of remaining) {
      if (total <= this.maxSize) break;
      await this.#remove(entry);
      total -= entry.size;
    }
    await this.#save();
  }

  async #remove(entry) {
    await fs.rm(entry.filePath, { force: true });
    this.entriesById.delete(entry.mediaId);
    if (this.entriesByVideoId.get(entry.videoId)?.mediaId === entry.mediaId) {
      this.entriesByVideoId.delete(entry.videoId);
    }
  }

  async #save() {
    this.saveQueue = this.saveQueue
      .catch(() => {})
      .then(async () => {
        await fs.mkdir(this.cacheDir, { recursive: true });
        const payload = JSON.stringify([...this.entriesById.values()], null, 2);
        const tempPath = path.join(this.cacheDir, `cache-index.${process.pid}.${Date.now()}.tmp`);
        const handle = await fs.open(tempPath, "w");
        try {
          await handle.writeFile(payload, "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
        await fs.rename(tempPath, this.indexPath);
      });
    await this.saveQueue;
  }
}
