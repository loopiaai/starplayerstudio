// Imported ONLY by the capacity bundle. No application imports this adapter.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export const state = {
  jobs: [], claims: [], completions: [], failures: [], errors: [],
  queries: 0, payments: 0, providerCalls: {}, activePeak: 0,
};
export const settings = JSON.parse(process.env.CAPACITY_SETTINGS);
export const fixtureDir = process.env.CAPACITY_FIXTURES;
export const logger = {
  info() {}, warn() {},
  error(...args) { state.errors.push(JSON.stringify(args)); },
};
export const commentaryJobsTable = new Proxy({}, { get: (_, key) => ({ table: "job", key }) });
export const commentaryUploadsTable = new Proxy({}, { get: (_, key) => ({ table: "upload", key }) });
export const commentaryUploadIntentsTable = {};
const columnValue = (row, column) => row[column.table]?.[column.key];
export const eq = (column, value) => row => columnValue(row, column) === value;
export const lt = (column, value) => row => columnValue(row, column) < value;
export const gt = (column, value) => row => columnValue(row, column) > value;
export const and = (...filters) => row => filters.every(f => f(row));
export const inArray = (column, values) => row => values.includes(columnValue(row, column));
export const desc = column => column;
export const sql = () => { throw new Error("Unexpected SQL outside supported capacity paths"); };
const delay = async () => { state.queries++; await sleep(settings.dbDelayMs); };

// Deliberately small query double: implements only the actual read/claim/fenced
// update paths used by this test. Unknown SQL or operations fail closed.
export const db = {
  select(projection) {
    let filter = () => true, joined = false, limit = Infinity;
    const run = async () => {
      await delay();
      return state.jobs.filter(filter).slice(0, limit).map(row => {
        if (joined) return structuredClone(row);
        if (!projection) return structuredClone(row.job);
        return Object.fromEntries(Object.entries(projection).map(([key, column]) => [key, columnValue(row, column)]));
      });
    };
    const chain = {
      from() { return chain; },
      innerJoin() { joined = true; return chain; },
      where(predicate) { filter = predicate; return chain; },
      orderBy() { return chain; },
      limit(value) { limit = value; return chain; },
      then(resolve, reject) { return run().then(resolve, reject); },
    };
    return chain;
  },
  update() {
    let values, filter, applied;
    const run = async () => {
      if (applied) return applied;
      await delay();
      applied = state.jobs.filter(filter).map(row => {
        const oldStatus = row.job.status;
        Object.assign(row.job, structuredClone(values));
        if (row.job.status === "completed" && oldStatus !== "completed") {
          state.completions.push({ id: row.job.id, at: performance.now() });
        }
        if (row.job.status === "failed" && oldStatus !== "failed") state.failures.push(row.job.id);
        return { id: row.job.id };
      });
      return applied;
    };
    const chain = {
      set(value) { values = value; return chain; },
      where(predicate) { filter = predicate; return chain; },
      returning() { return run(); },
      then(resolve, reject) { return run().then(resolve, reject); },
    };
    return chain;
  },
};
export const pool = {
  async query(query, params) {
    assert(query.includes("FOR UPDATE SKIP LOCKED") && query.includes("RETURNING job.id"),
      "Only the real worker claim SQL is supported");
    await delay();
    const row = state.jobs.find(({ job }) => job.status === "queued" &&
      job.processingAttempts < params[0] && !params[1].includes(job.id));
    if (!row) return { rows: [] };
    assert(row.job.paidAt, "Synthetic job must already be marked paid");
    row.job.status = "processing";
    row.job.stage = "analysis";
    row.job.progress = 5;
    row.job.processingAttempts++;
    row.job.startedAt ??= new Date();
    row.job.leaseExpiresAt = new Date(Date.now() + 120_000);
    state.claims.push({ id: row.job.id, at: performance.now() });
    state.activePeak = Math.max(state.activePeak, state.jobs.filter(r => r.job.status === "processing").length);
    return { rows: [{ id: row.job.id, processing_attempts: row.job.processingAttempts }] };
  },
};
export function seedJobs(count) {
  for (let i = 0; i < count; i++) {
    const id = randomUUID(), uploadId = randomUUID(), now = new Date();
    const input = settings.inputProfiles[i % settings.inputProfiles.length];
    state.jobs.push({
      job: { id, uploadId, ownerId: "capacity-synthetic", personality: "professional",
        language: "en", voiceId: "capacity-tone", voiceName: "Synthetic tone",
        status: "queued", stage: "queued", progress: 0, processingAttempts: 0,
        paidAt: now, createdAt: now, updatedAt: now, leaseExpiresAt: null,
        startedAt: null, completedAt: null, playerName: null, teamName: "Capacity FC",
        focusMode: "team", playerRole: null, playerCue: null, focusNote: null,
        events: [], segments: [], shotstackRenderId: null, shotstackSourceId: null,
        resultObjectPath: null, resultPath: null, errorMessage: null },
      upload: { id: uploadId, ownerId: "capacity-synthetic", fileName: "synthetic.mp4",
        createdAt: now, durationSeconds: input.durationSeconds, sizeBytes: input.sizeBytes,
        width: input.width, height: input.height,
        frameRate: Number(input.frameRate.split("/")[0]) / Number(input.frameRate.split("/")[1] ?? 1),
        sourceObjectPath: `/capacity/${input.fileName}`, footballCheck: null },
    });
  }
}
export async function provider(name) {
  state.providerCalls[name] = (state.providerCalls[name] ?? 0) + 1;
  await sleep(settings.providerDelayMs);
}
export async function queueVerifiedPaidCommentaryJobs() { state.payments++; }
export async function refreshPendingCommentaryPayments() { state.payments++; }
export async function cleanupExpiredMedia() {}
export async function migrateLegacyMedia() {}
export async function deleteOwnedJobMedia() { throw new Error("Capacity must not delete app media"); }
export async function ensureLocalPrivateSource(objectPath, _size, destination) {
  await provider("storage-download");
  await copyFile(path.join(fixtureDir, path.basename(objectPath)), destination);
}
export async function privateObjectExists() { return false; }
export async function uploadLocalFileToPrivateStorage(file) {
  await provider("storage-upload");
  const bytes = await readFile(file);
  assert(bytes.length > 1000);
  return "/capacity/result";
}
export async function deletePrivateObject() {}
export async function deleteShotstackSource() { await provider("ingest-delete"); }
export async function uploadSourceToShotstack(file, check) {
  await check();
  await provider("ingest");
  return { sourceId: file, sourceUrl: file };
}
const renders = new Map();
export async function renderWithShotstack(input) {
  await provider("render");
  await input.onPoll();
  const id = randomUUID();
  renders.set(id, input.sourceUrl);
  await input.onRenderId(id);
  return id;
}
export async function downloadShotstackOutput(id, jobId) {
  await provider("render-download");
  const destination = path.join(fixtureDir, `${jobId}.mp4`);
  await copyFile(renders.get(id), destination);
  return destination;
}
export async function listAvailableVoices() {
  await provider("voices");
  return [{ voiceId: "capacity-tone", name: "Synthetic tone", languages: ["en"] }];
}
export async function generateSpeechWithTimestamps({ text }) {
  await provider("speech");
  const characters = [...text];
  const duration = settings.voiceDurationSeconds ?? 1.5;
  return {
    audio: await readFile(path.join(fixtureDir, "voice.mp3")),
    alignment: { characters,
      character_start_times_seconds: characters.map((_, i) => i * duration / characters.length),
      character_end_times_seconds: characters.map((_, i) => (i + 1) * duration / characters.length) },
  };
}
export function forbidden() { throw new Error("Unstubbed capacity boundary invoked"); }
export const analyzeFootballFrames = forbidden, generateCommentarySegments = forbidden,
  generateSpeech = forbidden, shortenCommentarySegment = forbidden,
  createOrReuseCommentaryCheckout = forbidden, createPrivateUploadUrl = forbidden,
  downloadPrivateObject = forbidden, getPrivateObjectMetadata = forbidden,
  sendPrivateObject = forbidden;
export function requireAuth(req, _res, next) { req.dbUser = { id: "capacity-synthetic" }; next(); }
export async function syntheticScript() {
  await provider("writer");
  const lineCount = settings.scriptLines ?? 3;
  const starts = lineCount === 3
    ? [0.2, settings.clipSeconds / 3, settings.clipSeconds * 2 / 3]
    : Array.from({ length: lineCount }, (_, i) =>
      0.2 + i * (settings.clipSeconds - 1.4) / (lineCount - 1));
  return starts.map((startSeconds, i) => ({
    startSeconds, targetDurationSeconds: lineCount === 3 ? 2 : 1.15,
    spokenText: lineCount === 3
      ? (i ? "Moving forward again." : "Capacity FC move forward.")
      : (i === 0 ? `Capacity FC forward play ${i + 1}.` : `Forward play ${i + 1}.`),
    delivery: i === 1 ? "Steady; crowd=swell@0" : "Steady",
  }));
}
