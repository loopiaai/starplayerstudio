import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { build } from "esbuild";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import net from "node:net";

const exec = promisify(execFile);
const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(testDir, "../..");
const workspace = path.resolve(serverDir, "../..");
const requireFromServer = createRequire(path.join(serverDir, "package.json"));
const requireFromDb = createRequire(path.join(workspace, "lib/db/package.json"));
const requireFromApiZod = createRequire(path.join(workspace, "lib/api-zod/package.json"));
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const evidenceDir = path.join(workspace, "generated-artifacts/postgres-contention", runId);
const tempRoot = await mkdtemp(path.join(os.tmpdir(), "matchday-pg-contention-"));
const dataDir = path.join(tempRoot, "data");
const pgLog = path.join(tempRoot, "postgres.log");
const schemaName = `task36_${randomUUID().replaceAll("-", "")}`;
const ownerId = `task36-synthetic-${randomUUID()}`;
const uploadIds = Array.from({ length: 7 }, () => randomUUID());
const jobIds = Array.from({ length: 7 }, () => randomUUID());
const pgUser = process.env.USER || "runner";
const safeEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME || tempRoot,
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
  USER: pgUser,
  LOGNAME: pgUser,
};
const psqlPath = (await exec("bash", ["-lc", "command -v psql"], { env: safeEnv })).stdout.trim();
const pgBin = path.dirname(psqlPath);
let port = 0;
let postgresStarted = false;
let pool;
let report;
let failure;

async function reservePort() {
  const socket = net.createServer();
  await new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", resolve);
  });
  const address = socket.address();
  assert(address && typeof address === "object");
  const selected = address.port;
  await new Promise((resolve) => socket.close(resolve));
  return selected;
}

function connectionString(database, schema) {
  const url = new URL(`postgresql://${encodeURIComponent(pgUser)}@127.0.0.1:${port}/${database}`);
  if (schema) url.searchParams.set("options", `-csearch_path=${schema}`);
  return url.toString();
}

async function psql(database, sql) {
  await exec(path.join(pgBin, "psql"), [
    connectionString(database),
    "-X", "-v", "ON_ERROR_STOP=1", "-c", sql,
  ], { env: safeEnv, timeout: 20_000 });
}

const schemaSql = `
CREATE TABLE ${schemaName}.users (
  id varchar PRIMARY KEY,
  email varchar UNIQUE,
  first_name varchar,
  last_name varchar,
  profile_image_url varchar,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE ${schemaName}.commentary_uploads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id varchar NOT NULL REFERENCES ${schemaName}.users(id) ON DELETE CASCADE,
  file_name text NOT NULL,
  mime_type text NOT NULL,
  size_bytes integer NOT NULL,
  source_path text,
  source_object_path text,
  duration_seconds real NOT NULL,
  width integer NOT NULL,
  height integer NOT NULL,
  frame_rate real NOT NULL,
  football_check jsonb,
  football_checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE ${schemaName}.commentary_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id varchar NOT NULL REFERENCES ${schemaName}.users(id) ON DELETE CASCADE,
  upload_id uuid NOT NULL REFERENCES ${schemaName}.commentary_uploads(id) ON DELETE RESTRICT,
  parent_job_id uuid,
  personality text NOT NULL,
  language text NOT NULL DEFAULT 'en',
  voice_id text NOT NULL,
  voice_name text NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  stage text NOT NULL DEFAULT 'queued',
  progress integer NOT NULL DEFAULT 0,
  stripe_checkout_session_id text,
  stripe_checkout_livemode boolean,
  stripe_payment_intent_id text,
  paid_at timestamptz,
  events jsonb NOT NULL DEFAULT '[]'::jsonb,
  segments jsonb NOT NULL DEFAULT '[]'::jsonb,
  player_name varchar(80),
  team_name varchar(80),
  focus_mode text NOT NULL DEFAULT 'player',
  player_role text,
  player_cue varchar(100),
  focus_note varchar(240),
  display_name varchar(80),
  result_path text,
  result_object_path text,
  shotstack_render_id text,
  shotstack_source_id text,
  error_message text,
  processing_attempts integer NOT NULL DEFAULT 0,
  started_at timestamptz,
  completed_at timestamptz,
  lease_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX commentary_jobs_status_created_idx ON ${schemaName}.commentary_jobs(status, created_at);
CREATE OR REPLACE FUNCTION ${schemaName}.slow_commentary_job_update() RETURNS trigger
LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.012); RETURN NEW; END $$;
CREATE TRIGGER slow_commentary_job_update BEFORE UPDATE ON ${schemaName}.commentary_jobs
FOR EACH ROW EXECUTE FUNCTION ${schemaName}.slow_commentary_job_update();
`;

function testBoundariesPlugin() {
  return {
    name: "isolated-postgres-contention-boundaries",
    setup(builder) {
      builder.onResolve({ filter: /.*/ }, (args) => {
        if (args.path === "@workspace/db") {
          return { path: path.join(workspace, "lib/db/src/index.ts") };
        }
        if (args.path === "@workspace/api-zod") {
          return { path: path.join(workspace, "lib/api-zod/src/index.ts") };
        }
        const base = path.basename(args.path).replace(/\.(ts|js)$/, "");
        if (base === "requireAuth") return { path: "synthetic-auth", namespace: "test-stub" };
        if ([
          "commentaryPayments", "commentaryMediaLifecycle", "commentaryStorage", "commentaryAi",
          "simpleCommentary", "premiumListen", "shotstack", "logger", "servePrivateMedia", "mediaTools",
        ].includes(base)) return { path: base, namespace: "test-stub" };
        if (args.path.startsWith("@workspace/integrations-")) {
          return { path: "provider-disabled", namespace: "test-stub" };
        }
        if (args.path.startsWith("node:")) return { path: args.path, external: true };
        if (!args.path.startsWith(".") && !path.isAbsolute(args.path)) {
          for (const resolver of [requireFromServer, requireFromDb, requireFromApiZod]) {
            try {
              return { path: resolver.resolve(args.path), external: true };
            } catch {
              // The package may be owned by another workspace library.
            }
          }
          return undefined;
        }
        return undefined;
      });
      builder.onLoad({ filter: /.*/, namespace: "test-stub" }, (args) => {
        if (args.path === "synthetic-auth") return {
          contents: `export async function requireAuth(request,_response,next){request.dbUser={id:process.env.TEST_OWNER_ID};next()}`,
        };
        if (args.path === "provider-disabled") return {
          contents: `export const ai=new Proxy({}, {get(){throw new Error("External AI provider disabled in PostgreSQL test")}}); export const anthropic=ai;`,
        };
        const source = {
          commentaryPayments: `export async function queueVerifiedPaidCommentaryJobs(){} export async function refreshPendingCommentaryPayments(){} export async function createOrReuseCommentaryCheckout(){throw new Error("provider disabled")} export function isVerifiedPaidCommentaryCheckout(){return false}`,
          commentaryMediaLifecycle: `export async function cleanupExpiredMedia(){} export async function migrateLegacyMedia(){} export async function deleteOwnedJobMedia(){throw new Error("media deletion disabled")}`,
          commentaryStorage: `export async function ensureLocalPrivateSource(){throw new Error("storage disabled")} export async function deletePrivateObject(){} export async function privateObjectExists(){return false} export async function uploadLocalFileToPrivateStorage(){throw new Error("storage disabled")} export async function createPrivateUploadUrl(){throw new Error("storage disabled")} export async function downloadPrivateObject(){throw new Error("storage disabled")} export async function getPrivateObjectMetadata(){throw new Error("storage disabled")} export async function readPrivateObject(){throw new Error("storage disabled")}`,
          commentaryAi: `export async function analyzeFootballFrames(){throw new Error("AI provider disabled")} export async function generateCommentarySegments(){throw new Error("AI provider disabled")} export async function generateSpeech(){throw new Error("AI provider disabled")} export async function generateSpeechWithTimestamps(){throw new Error("AI provider disabled")} export async function listAvailableVoices(){return []} export async function shortenCommentarySegment(){throw new Error("AI provider disabled")}`,
          simpleCommentary: `export async function performCommentary(){} export async function crowdCuesFromTracks(){return []} export async function goalTimesFromEvents(){return []} export function simpleCommentaryEnabled(){return false} export async function rewriteForTiming(){} export async function seeClip(){} export async function writeCommentary(){} export async function listenToFinishedClip(){return {pass:true,problems:[]}}`,
          premiumListen: `export async function reviewCopy(){} export function premiumListenEnabled(){return false}`,
          shotstack: `export async function deleteShotstackSource(){} export async function downloadShotstackOutput(){} export async function renderWithShotstack(){} export async function uploadSourceToShotstack(){}`,
          logger: `export const logger={info(){},warn(){},error(){}}`,
          servePrivateMedia: `export async function sendPrivateObject(){}`,
          mediaTools: `export async function changeAudioTempo(){} export async function extractFrames(){} export async function measureMaxVolumeDb(){return -10} export async function mixNarrationIntoVideo(){} export async function probeAudioDuration(){return 1} export async function probeVideo(){return {durationSeconds:12,width:640,height:360,frameRate:30}}`,
        };
        return { contents: source[args.path] ?? "", loader: "js" };
      });
      builder.onLoad({ filter: /\/db\/src\/index\.ts$/ }, async (args) => ({
        contents: (await readFile(args.path, "utf8"))
          .replace("new Pool({ connectionString: process.env.DATABASE_URL })",
            "new Pool({ connectionString: process.env.DATABASE_URL, max: 3 })"),
        loader: "ts",
        resolveDir: path.dirname(args.path),
      }));
      builder.onLoad({ filter: /\/commentaryPipeline\.ts$/ }, async (args) => ({
        contents: (await readFile(args.path, "utf8"))
          .replace("run = processJob,", "run = globalThis.__POSTGRES_CONTENTION_RUN__ ?? processJob,")
          .replace("void superviseAttempt(claim)", "void superviseAttempt(claim, { heartbeatMs: 40 })")
          + "\nexport const postgresContentionPoll = pollForJob;\n"
          + "export const postgresContentionRecover = recoverExpiredJobs;\n"
          + "export const postgresContentionInFlight = () => inFlightAttempts.size;\n",
        loader: "ts",
        resolveDir: path.dirname(args.path),
      }));
    },
  };
}

try {
  await mkdir(evidenceDir, { recursive: true });
  port = await reservePort();
  await exec(path.join(pgBin, "initdb"), [
    "-D", dataDir, "-U", pgUser, "--auth-local=trust", "--auth-host=trust",
    "--encoding=UTF8", "--no-locale",
  ], { env: safeEnv, timeout: 60_000 });
  await exec(path.join(pgBin, "pg_ctl"), [
    "-D", dataDir, "-l", pgLog, "-o",
    `-h 127.0.0.1 -p ${port} -c max_connections=16 -c listen_addresses=127.0.0.1 -c unix_socket_directories=${tempRoot}`,
    "-w", "start",
  ], { env: safeEnv, timeout: 30_000 });
  postgresStarted = true;
  await exec(path.join(pgBin, "createdb"), ["-h", "127.0.0.1", "-p", String(port), "-U", pgUser, "task36_test"],
    { env: safeEnv, timeout: 20_000 });
  await psql("task36_test", `CREATE SCHEMA ${schemaName};`);
  await psql("task36_test", schemaSql);

  const bundleDir = await mkdtemp(path.join(serverDir, "node_modules/.cache/pg-contention-"));
  const bundlePath = path.join(bundleDir, "scenario.mjs");
  try {
    await build({
      entryPoints: [path.join(testDir, "postgres-contention-scenario.mjs")],
      outfile: bundlePath,
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external",
      plugins: [testBoundariesPlugin()],
      banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
      logLevel: "error",
    });
    const databaseUrl = connectionString("task36_test", schemaName);
    assert(databaseUrl.includes(`127.0.0.1:${port}`));
    process.env.DATABASE_URL = databaseUrl;
    process.env.TEST_OWNER_ID = ownerId;
    process.env.NODE_ENV = "test";
    process.env.WORKER_CONCURRENCY = "1";
    const module = await import(pathToFileURL(bundlePath));
    pool = module.pool;
    const { runPostgresContentionScenario } = module;
    const jobs = jobIds.map((id, index) => ({
      id,
      uploadId: uploadIds[index],
      status: index === 6 ? "processing" : "queued",
      processingAttempts: index === 6 ? 1 : 0,
      createdAt: new Date(Date.now() - (10 - index) * 1_000),
    }));
    await initializeRows(bundlePath, ownerId, jobs);
    report = await runPostgresContentionScenario({ jobs, ownerId });
    report = {
      ...report,
      recordedAt: new Date().toISOString(),
      isolation: {
        database: "temporary local PostgreSQL database",
        schema: schemaName,
        generatedRowsOnly: true,
        productionOrCustomerDataUsed: false,
        externalProviders: "stubbed",
      },
    };
  } finally {
    if (pool) await pool.end().catch(() => {});
    await rm(bundleDir, { recursive: true, force: true });
  }
  assert.equal(report.result, "PASS");
  assert.equal(report.duplicateClaims, 0);
  assert.equal(report.api.errors, 0);
} catch (error) {
  const log = await readFile(pgLog, "utf8").catch(() => "");
  failure = String(error);
  console.error("Disposable PostgreSQL contention test failed.", error);
  if (log) console.error(log.slice(-8_000));
} finally {
  let postgresStopped = !postgresStarted;
  if (postgresStarted) {
    try {
      await exec(path.join(pgBin, "pg_ctl"), ["-D", dataDir, "-m", "immediate", "-w", "stop"],
        { env: safeEnv, timeout: 20_000 });
      postgresStopped = true;
    } catch (error) {
      failure ??= `PostgreSQL cleanup failed: ${error.message}`;
      console.error("PostgreSQL cleanup failed:", error.message);
    }
  }
  await rm(tempRoot, { recursive: true, force: true });
  if (report) {
    report.cleanup = {
      postgresStopped,
      temporaryClusterRemoved: true,
      disposableSchemaDroppedWithCluster: true,
    };
    if (failure) report.failure = failure;
    const reportPath = path.join(evidenceDir, "report.json");
    await writeFile(reportPath, JSON.stringify(report, null, 2));
    console.log(`PostgreSQL contention test: ${failure ? "FAIL" : report.result}`);
    console.log(`Claims: ${report.claimCount}; duplicates: ${report.duplicateClaims}; API errors: ${report.api.errors}`);
    console.log(`Evidence: ${path.relative(workspace, reportPath)}`);
  }
}

if (failure) process.exitCode = 1;

async function initializeRows(bundlePath, owner, jobs) {
  const source = `
    import { pool } from "@workspace/db";
    const owner = ${JSON.stringify(owner)};
    const jobs = ${JSON.stringify(jobs)};
    await pool.query("INSERT INTO users(id) VALUES ($1)", [owner]);
    for (const [index, job] of jobs.entries()) {
      await pool.query(
        "INSERT INTO commentary_uploads(id, owner_id, file_name, mime_type, size_bytes, duration_seconds, width, height, frame_rate, created_at) VALUES ($1,$2,$3,'video/mp4',100,12,640,360,30,$4)",
        [job.uploadId, owner, "synthetic-" + index + ".mp4", job.createdAt],
      );
      await pool.query(
        "INSERT INTO commentary_jobs(id, owner_id, upload_id, personality, language, voice_id, voice_name, status, stage, progress, paid_at, team_name, focus_mode, processing_attempts, lease_expires_at, created_at) VALUES ($1,$2,$3,'professional','en','synthetic-voice','Synthetic voice',$4,$5,0,now(),'Synthetic FC','team',$6,$7,$8)",
        [job.id, owner, job.uploadId, job.status, job.status === "processing" ? "analysis" : "queued", job.processingAttempts, job.status === "processing" ? new Date(Date.now() - 60_000) : null, job.createdAt],
      );
    }
    await pool.end();
  `;
  const initPath = bundlePath.replace(/scenario\.mjs$/, "seed.mjs");
  await build({
    stdin: { contents: source, resolveDir: serverDir, sourcefile: "seed.mjs" },
    outfile: initPath,
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    plugins: [{
      name: "seed-db-source",
      setup(builder) {
        builder.onResolve({ filter: /^@workspace\/db$/ }, () => ({
          path: path.join(workspace, "lib/db/src/index.ts"),
        }));
        builder.onResolve({ filter: /.*/ }, (args) => {
          if (args.path.startsWith("node:")) return { path: args.path, external: true };
          if (args.path.startsWith(".") || path.isAbsolute(args.path)) return undefined;
          for (const resolver of [requireFromServer, requireFromDb, requireFromApiZod]) {
            try {
              return { path: resolver.resolve(args.path), external: true };
            } catch {
              // Continue through workspace package resolvers.
            }
          }
          return undefined;
        });
        builder.onLoad({ filter: /\/db\/src\/index\.ts$/ }, async (args) => ({
          contents: (await readFile(args.path, "utf8"))
            .replace("new Pool({ connectionString: process.env.DATABASE_URL })",
              "new Pool({ connectionString: process.env.DATABASE_URL, max: 3 })"),
          loader: "ts",
          resolveDir: path.dirname(args.path),
        }));
      },
    }],
    logLevel: "error",
  });
  await import(pathToFileURL(initPath));
  await rm(initPath, { force: true });
}
