import { relations, sql } from "drizzle-orm";
import {
  index,
  integer,
  boolean,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { z } from "zod/v4";
import { usersTable } from "./auth";

export type SportEvent = {
  kind: string;
  timestampSeconds: number;
  description: string;
  confidence: number;
  actorRole?: "featured" | "other" | "unknown";
  recipientRole?: "featured" | "other" | "unknown";
  attributionConfidence?: number;
  visualEvidence?: string;
};

export type CommentarySegment = {
  startSeconds: number;
  targetDurationSeconds: number;
  spokenText: string;
  delivery: string;
};

/** Pre-payment screening result; events are a fallback for paid analysis. */
export type FootballPrecheckResult = {
  passed: boolean;
  reason: string;
  events: SportEvent[];
  model: string;
  checkedAt: string;
};

export type CommentaryFocusMode = "team" | "player";
export type CommentaryPlayerRole = "goalkeeper" | "defender" | "midfielder" | "forward" | "unspecified";

export const commentaryUploadsTable = pgTable(
  "commentary_uploads",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: varchar("owner_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    fileName: text("file_name").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    sourcePath: text("source_path"),
    sourceObjectPath: text("source_object_path"),
    durationSeconds: real("duration_seconds").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    frameRate: real("frame_rate").notNull(),
    footballCheck: jsonb("football_check").$type<FootballPrecheckResult>(),
    footballCheckedAt: timestamp("football_checked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("commentary_uploads_owner_created_idx").on(
      table.ownerId,
      table.createdAt,
    ),
  ],
);

export const commentaryUploadIntentsTable = pgTable(
  "commentary_upload_intents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: varchar("owner_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    objectPath: text("object_path").notNull(),
    fileName: text("file_name").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    status: text("status").notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("commentary_upload_intents_object_path_idx").on(table.objectPath),
    index("commentary_upload_intents_owner_created_idx").on(
      table.ownerId,
      table.createdAt,
    ),
    index("commentary_upload_intents_expiry_idx").on(table.expiresAt),
  ],
);

export const commentaryJobsTable = pgTable(
  "commentary_jobs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: varchar("owner_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    uploadId: uuid("upload_id")
      .notNull()
      .references(() => commentaryUploadsTable.id, { onDelete: "restrict" }),
    parentJobId: uuid("parent_job_id"),
    personality: text("personality").notNull(),
    language: text("language").notNull().default("en"),
    voiceId: text("voice_id").notNull(),
    voiceName: text("voice_name").notNull(),
    status: text("status").notNull().default("queued"),
    stage: text("stage").notNull().default("queued"),
    progress: integer("progress").notNull().default(0),
    stripeCheckoutSessionId: text("stripe_checkout_session_id"),
    stripeCheckoutLivemode: boolean("stripe_checkout_livemode"),
    stripePaymentIntentId: text("stripe_payment_intent_id"),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    events: jsonb("events")
      .$type<SportEvent[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    segments: jsonb("segments")
      .$type<CommentarySegment[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    playerName: varchar("player_name", { length: 80 }),
    teamName: varchar("team_name", { length: 80 }),
    focusMode: text("focus_mode").notNull().default("player"),
    playerRole: text("player_role"),
    playerCue: varchar("player_cue", { length: 100 }),
    focusNote: varchar("focus_note", { length: 240 }),
    displayName: varchar("display_name", { length: 80 }),
    resultPath: text("result_path"),
    resultObjectPath: text("result_object_path"),
    shotstackRenderId: text("shotstack_render_id"),
    shotstackSourceId: text("shotstack_source_id"),
    errorMessage: text("error_message"),
    processingAttempts: integer("processing_attempts").notNull().default(0),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index("commentary_jobs_owner_created_idx").on(
      table.ownerId,
      table.createdAt,
    ),
    index("commentary_jobs_status_created_idx").on(
      table.status,
      table.createdAt,
    ),
    index("commentary_jobs_upload_idx").on(table.uploadId),
    uniqueIndex("commentary_jobs_stripe_checkout_session_idx")
      .on(table.stripeCheckoutSessionId)
      .where(sql`${table.stripeCheckoutSessionId} IS NOT NULL`),
    uniqueIndex("commentary_jobs_one_original_upload_idx")
      .on(table.uploadId)
      .where(sql`${table.parentJobId} IS NULL`),
  ],
);

export const commentaryUploadsRelations = relations(
  commentaryUploadsTable,
  ({ one, many }) => ({
    owner: one(usersTable, {
      fields: [commentaryUploadsTable.ownerId],
      references: [usersTable.id],
    }),
    jobs: many(commentaryJobsTable),
  }),
);

export const commentaryJobsRelations = relations(
  commentaryJobsTable,
  ({ one }) => ({
    owner: one(usersTable, {
      fields: [commentaryJobsTable.ownerId],
      references: [usersTable.id],
    }),
    upload: one(commentaryUploadsTable, {
      fields: [commentaryJobsTable.uploadId],
      references: [commentaryUploadsTable.id],
    }),
  }),
);

export const commentaryJobPersonalitySchema = z.enum([
  "professional",
  "epic",
  "hilarious",
  "savage",
]);

export type CommentaryPersonality = z.infer<
  typeof commentaryJobPersonalitySchema
>;
