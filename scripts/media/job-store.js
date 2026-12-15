import { randomUUID } from "node:crypto";

export const JOB_STATUS = Object.freeze({
  PROCESSING: "processing",
  READY: "ready",
  ERROR: "error",
});

/** 최대 동시 실행 수를 지키면서 같은 영상의 준비 작업을 하나로 합친다. */
export class JobStore {
  constructor({ maxConcurrent = 2, createId = randomUUID } = {}) {
    this.maxConcurrent = maxConcurrent;
    this.createId = createId;
    this.activeCount = 0;
    this.activeBackground = 0;
    this.queue = [];
    this.jobsById = new Map();
    this.jobsByVideoId = new Map();
  }

  get(mediaId) {
    return this.jobsById.get(mediaId) ?? null;
  }

  getByVideoId(videoId) {
    return this.jobsByVideoId.get(videoId) ?? null;
  }

  update(mediaId, patch = {}) {
    const job = this.get(mediaId);
    if (!job || job.status !== JOB_STATUS.PROCESSING) return job;
    const nextStage = typeof patch.stage === "string" ? patch.stage : job.stage;
    const stageChanged = nextStage !== job.stage;
    job.stage = nextStage;
    if (Number.isFinite(patch.overallProgress)) {
      job.overallProgress = Math.max(job.overallProgress, Math.min(99, Math.max(0, Math.floor(patch.overallProgress))));
    }
    if (Number.isFinite(patch.stageProgress)) {
      const value = Math.min(100, Math.max(0, Math.floor(patch.stageProgress)));
      job.stageProgress = stageChanged ? value : Math.max(job.stageProgress, value);
    }
    if (Number.isFinite(patch.duration) && patch.duration >= 0) job.duration = patch.duration;
    return job;
  }

  forget(mediaId) {
    const job = this.get(mediaId);
    if (!job || job.status === JOB_STATUS.PROCESSING) return false;
    this.jobsById.delete(mediaId);
    if (this.jobsByVideoId.get(job.videoId)?.mediaId === mediaId) {
      this.jobsByVideoId.delete(job.videoId);
    }
    return true;
  }

  createReady(entry) {
    const existing = this.getByVideoId(entry.videoId);
    if (existing) return existing;
    const job = {
      mediaId: entry.mediaId,
      videoId: entry.videoId,
      status: JOB_STATUS.READY,
      result: entry,
      error: null,
      stage: "ready",
      overallProgress: 100,
      stageProgress: 100,
      duration: Number.isFinite(entry.duration) ? entry.duration : null,
    };
    this.jobsById.set(job.mediaId, job);
    this.jobsByVideoId.set(job.videoId, job);
    return job;
  }

  promote(videoId) {
    const task = this.queue.find((entry) => entry.job.videoId === videoId);
    if (task) { task.priority = "foreground"; this.#drain(); }
    return this.getByVideoId(videoId);
  }

  enqueue(videoId, work, { priority = "foreground" } = {}) {
    const existing = this.getByVideoId(videoId);
    if (existing) {
      if (priority !== "background") this.promote(videoId);
      return existing;
    }

    const job = {
      mediaId: this.createId(),
      videoId,
      status: JOB_STATUS.PROCESSING,
      result: null,
      error: null,
      stage: "queued",
      overallProgress: 0,
      stageProgress: 0,
      duration: null,
    };
    this.jobsById.set(job.mediaId, job);
    this.jobsByVideoId.set(videoId, job);
    this.queue.push({ job, work, priority: priority === "background" ? priority : "foreground" });
    this.#drain();
    return job;
  }

  #drain() {
    while (this.activeCount < this.maxConcurrent && this.queue.length > 0) {
      let index = this.queue.findIndex((task) => task.priority === "foreground");
      if (index < 0) {
        // Speculative downloads leave a slot for explicit user requests.
        if (this.activeBackground >= Math.max(1, this.maxConcurrent - 1)) return;
        index = 0;
      }
      const [task] = this.queue.splice(index, 1);
      const background = task.priority === "background";
      if (background) this.activeBackground += 1;
      this.activeCount += 1;
      this.update(task.job.mediaId, { stage: "resolving", overallProgress: 1, stageProgress: 0 });
      Promise.resolve()
        .then(() => task.work(task.job))
        .then((result) => {
          task.job.status = JOB_STATUS.READY;
          task.job.result = result;
          task.job.stage = "ready";
          task.job.overallProgress = 100;
          task.job.stageProgress = 100;
          if (Number.isFinite(result?.duration)) task.job.duration = result.duration;
        })
        .catch((error) => {
          task.job.status = JOB_STATUS.ERROR;
          task.job.stage = "error";
          task.job.error = {
            code: error?.code || "PREPARE_FAILED",
            message: error?.publicMessage || "Video preparation failed.",
          };
        })
        .finally(() => {
          this.activeCount -= 1;
          if (background) this.activeBackground -= 1;
          this.#drain();
        });
    }
  }
}
