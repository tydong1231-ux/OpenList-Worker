// @ts-nocheck -- audit probe (stubbed fetch, in-memory config store); kept out of `pnpm lint`.
// Invariant: after POST /api/admin/storage/update, the saved addition = {...submitted, ...driver write-back}.
// Failed on the audited code (fixed in 0cf509b; both cases pass since):
//   - QuarkTV: getDriver() does `return getOrCreateDriver(...)` without `await` inside try/finally, so the
//     finally drops the deferred-persistence flag before init's token write-back runs; persistQuarkState then
//     sees a `modified` mismatch and throws -> HTTP 500, and the rotated tokens are discarded.
//   - OneDrive: the token callback copies the OLD stored addition over the submitted one, so admin edits are undone.
// Changing that line in src/backend/internal/op/storage.ts to `return await getOrCreateDriver(...)` also makes
// src/backend/server/storage_update_guangyapan.test.ts (upstream #142) pass.
import assert from "node:assert/strict"
import { test } from "node:test"
import { Hono } from "hono"
import { adminRouter } from "../../../src/backend/server/admin.ts"
import { getDb, saveDb } from "../../../src/backend/internal/model/db.ts"

const json = (b: any) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } })

async function run(storage: any, submitted: any, stub: (url: URL, init: any) => Response) {
  const env: any = {}
  await saveDb({ settings: [{ key: "token", value: "admin-token" }], users: [], storages: [storage], shares: [], metas: [] }, env)
  const app = new Hono()
  app.route("/api/admin", adminRouter)
  const orig = globalThis.fetch
  globalThis.fetch = (async (input: any, init?: any) => stub(new URL(String(input)), init)) as any
  let body: any
  try {
    const res = await app.request("/api/admin/storage/update", {
      method: "POST",
      headers: { Authorization: "Bearer admin-token", "Content-Type": "application/json" },
      body: JSON.stringify(submitted),
    }, env)
    body = await res.json()
  } finally {
    globalThis.fetch = orig
  }
  const db: any = await getDb(env)
  const saved = db.storages.find((s: any) => s.id === storage.id)
  return { body, addition: JSON.parse(saved.addition) }
}

test("QuarkTV: an admin edit that refreshes the token during init succeeds and keeps the rotated tokens", async () => {
  const add = { refresh_token: "rt1", access_token: "", device_id: "0123456789abcdef0123456789abcdef", root_folder_id: "0" }
  const r = await run(
    { id: 8, driver: "QuarkTV", mount_path: "/q", addition: JSON.stringify(add), disabled: false, modified: "2026-01-01T00:00:00.000Z" },
    { id: 8, driver: "QuarkTV", mount_path: "/q", addition: JSON.stringify({ ...add, root_folder_id: "abc" }) },
    (u) => (u.pathname.endsWith("/token") ? json({ code: 200, data: { access_token: "at2", refresh_token: "rt2" } }) : json({})),
  )
  assert.equal(r.body.code, 200, `admin update failed: ${r.body.message}`)
  assert.equal(r.addition.refresh_token, "rt2")
  assert.equal(r.addition.root_folder_id, "abc")
})

test("OneDrive: an admin edit survives the refresh-token rotation during init", async () => {
  const add = { refresh_token: "r1", root_folder_path: "/", region: "global", client_id: "cid", client_secret: "cs", redirect_uri: "https://x/cb", chunk_size: 5 }
  const r = await run(
    { id: 7, driver: "Onedrive", mount_path: "/od", addition: JSON.stringify(add), disabled: false, modified: "2026-01-01T00:00:00.000Z" },
    { id: 7, driver: "Onedrive", mount_path: "/od", addition: JSON.stringify({ ...add, root_folder_path: "/new" }) },
    (u) => (u.pathname.endsWith("/oauth2/v2.0/token") || u.pathname.endsWith("/renewapi")
      ? json({ access_token: "a2", refresh_token: "r2", expires_in: 3600 })
      : json({})),
  )
  assert.equal(r.addition.refresh_token, "r2")
  assert.equal(r.addition.root_folder_path, "/new")
})
