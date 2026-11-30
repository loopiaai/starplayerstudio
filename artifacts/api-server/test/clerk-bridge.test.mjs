import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { transformSync } from "esbuild";

const source = readFileSync(new URL("../src/middlewares/requireAuth.ts", import.meta.url), "utf8");
const { code } = transformSync(source, { loader: "ts", format: "cjs" });

function harness({ auth, rows = [], inserted = [] }) {
  const calls = { lookups: [], inserts: [], next: 0 };
  const db = {
    select: () => ({
      from: () => ({
        where: (condition) => ({
          limit: async () => {
            calls.lookups.push(condition.value);
            return rows.shift() ?? [];
          },
        }),
      }),
    }),
    insert: () => ({
      values: (value) => {
        calls.inserts.push(value);
        return { onConflictDoNothing: () => ({ returning: async () => inserted }) };
      },
    }),
  };
  const module = { exports: {} };
  const dependencies = {
    "@clerk/express": { getAuth: () => auth },
    "@workspace/db": { db, usersTable: { id: "id" } },
    "drizzle-orm": { eq: (column, value) => ({ column, value }) },
    // Guest checkout helpers: not exercised by these account-only checks.
    "../lib/guestSession": {
      clearGuestCookie() {}, setGuestCookie() {}, readGuestToken: () => null,
      guestUserId: (token) => `guest_${token}`, newGuestToken: () => "t", isGuestUserId: (id) => String(id).startsWith("guest_"),
      clientAddress: () => "203.0.113.1",
      uploadsPerAddress: { allow: () => true }, newGuestsPerAddress: { allow: () => true }, newGuestsOverall: { allow: () => true },
    },
    "../lib/guestClaim": { claimGuestClips: async () => 0 },
    "../lib/logger": { logger: { info() {}, warn() {}, error() {} } },
  };
  new Function("require", "module", "exports", code)(
    (name) => {
      assert.ok(name in dependencies, `Unexpected dependency ${name}`);
      return dependencies[name];
    },
    module,
    module.exports,
  );
  const request = {};
  const response = {
    status(value) { this.statusCode = value; return this; },
    json(value) { this.body = value; return this; },
  };
  return {
    calls, request, response,
    run: () => module.exports.requireAuth(request, response, () => calls.next++),
  };
}

test("anonymous requests are rejected before querying local data", async () => {
  const h = harness({ auth: { userId: null } });
  await h.run();
  assert.equal(h.response.statusCode, 401);
  assert.deepEqual(h.calls.lookups, []);
  assert.equal(h.calls.next, 0);
});

test("migrated users resolve by legacy claims ID and preserve existing app data", async () => {
  const user = { id: "legacy-subject", role: "owner", email: "unchanged@example.com" };
  const h = harness({
    auth: { userId: "user_clerk_native", sessionClaims: { userId: user.id } },
    rows: [[user]],
  });
  await h.run();
  assert.deepEqual(h.calls.lookups, ["legacy-subject"]);
  assert.deepEqual(h.calls.inserts, []);
  assert.equal(h.request.dbUser, user);
  assert.equal(h.calls.next, 1);
});

test("first requests create a local row without copying nullable identity fields", async () => {
  const user = { id: "user_new" };
  const h = harness({
    auth: { userId: user.id, sessionClaims: { userId: user.id, email: "clerk@example.com", firstName: "Clerk" } },
    rows: [[]],
    inserted: [user],
  });
  await h.run();
  assert.deepEqual(h.calls.inserts, [{ id: "user_new" }]);
  assert.equal(h.request.dbUser, user);
  assert.equal(h.calls.next, 1);
});

test("concurrent first requests re-read the winning insert", async () => {
  const user = { id: "user_race" };
  const h = harness({
    auth: { userId: user.id, sessionClaims: { userId: user.id } },
    rows: [[], [user]],
  });
  await h.run();
  assert.deepEqual(h.calls.lookups, [user.id, user.id]);
  assert.equal(h.request.dbUser, user);
  assert.equal(h.calls.next, 1);
});

test("missing or malformed legacy claims never fall back to a different account ID", async () => {
  for (const userId of [undefined, "", 123]) {
    const h = harness({ auth: { userId: "user_native", sessionClaims: { userId } } });
    await h.run();
    assert.equal(h.response.statusCode, 403);
    assert.deepEqual(h.calls.lookups, []);
    assert.equal(h.calls.next, 0);
  }
});

test("an unavailable local account returns a terminal access error", async () => {
  const h = harness({
    auth: { userId: "user_missing", sessionClaims: { userId: "user_missing" } },
    rows: [[], []],
  });
  await h.run();
  assert.equal(h.response.statusCode, 403);
  assert.equal(h.calls.next, 0);
});
