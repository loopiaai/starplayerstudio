import { index, pgTable, text, timestamp, uuid, varchar } from "drizzle-orm/pg-core";

/**
 * One free first clip per new account AND per verified email address.
 *
 * Deliberately not foreign-keyed to users or jobs: a grant must outlive an
 * account or clip being deleted, so deleting and re-creating an account (or
 * using a Gmail alias of the same inbox) never earns a second free clip.
 * email_key is the normalised verified address (lower-case, "+tag" removed,
 * dots ignored for Gmail). job_id is the clip the free offer was used on.
 */
export const freeClipGrantsTable = pgTable(
  "free_clip_grants",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: varchar("account_id").notNull().unique(),
    emailKey: text("email_key").notNull().unique(),
    jobId: uuid("job_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("free_clip_grants_created_at_idx").on(table.createdAt)],
);

export type FreeClipGrant = typeof freeClipGrantsTable.$inferSelect;
