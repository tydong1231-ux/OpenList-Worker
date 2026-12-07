// @ts-nocheck -- audit probe (node:sqlite + test-only fakes, no fast-check); kept out of `pnpm lint`.
// Model-based check of the real gallery cron (runGalleryCron → scanStep) on node:sqlite + a fake Quark TV API.
// Scenario: one queued folder always fails upstream (e.g. it was deleted after discovery).
// It asserts the invariant we want (no starvation, no budget drain). It failed on the audited code
// (24 retries, write_units=38454) and passes since e80c686; gallery-cron-failure.test.ts is the CI regression.
import { test } from "node:test"
import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { saveDb, setDbRequestScopeProvider } from "../../../src/backend/internal/model/db"
import { runGalleryCron } from "../../../src/backend/server/gallery-memory"

function fakeD1(sql: DatabaseSync) {
  const exec = (q: string, args: any[], mode: "all" | "first" | "run") => {
    const st = sql.prepare(q)
    const norm = args.map(a => (typeof a === "boolean" ? Number(a) : a === undefined ? null : a))
    if (/^\s*(SELECT|WITH|PRAGMA)/i.test(q) && !/\b(INSERT|UPDATE|DELETE)\b/i.test(q)) {
      const rows = st.all(...norm) as any[]
      return { results: rows, meta: { rows_read: rows.length, rows_written: 0, changes: 0 } }
    }
    const r = st.run(...norm)
    return { results: [], meta: { rows_read: 0, rows_written: Number(r.changes), changes: Number(r.changes) } }
  }
  const mk = (q: string, args: any[] = []): any => ({
    bind: (...a: any[]) => mk(q, a),
    all: async () => exec(q, args, "all"),
    first: async (col?: string) => { const r = exec(q, args, "all").results[0] ?? null; return r && col ? r[col] : r },
    run: async () => exec(q, args, "run"),
    raw: async () => exec(q, args, "all").results.map((r: any) => Object.values(r)),
    __q: q, __a: args,
  })
  return {
    prepare: (q: string) => mk(q),
    batch: async (stmts: any[]) => {
      sql.exec("BEGIN")
      try { const out = stmts.map(s => exec(s.__q, s.__a, "run")); sql.exec("COMMIT"); return out }
      catch (e) { sql.exec("ROLLBACK"); throw e }
    },
    exec: async (q: string) => { sql.exec(q); return { count: 1 } },
  }
}

test("a permanently failing queued folder blocks the full lane and drains the daily write budget", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 8, 1, 0) })
  const sql = new DatabaseSync(":memory:")
  const env: any = { DB: fakeD1(sql), DB_DRIVER: "d1", DB_FORMAT: "sql", DB_CIPHER: "none", JWT_SECRET: "0123456789abcdef0123456789abcdef" }
  setDbRequestScopeProvider(() => ({ env, pending: new WeakMap() }) as any)
  await saveDb({
    settings: [], metas: [], shares: [],
    users: [{ id: 1, username: "admin", role: 2, disabled: false, base_path: "/", permission: 0 }],
    storages: [{ id: 1, mount_path: "/夸克网盘", driver: "Quark_UC_TV", order: 0, disabled: false, modified: "2026-11-24T09:19:21.522Z",
      addition: JSON.stringify({ root_folder_path: "/", refresh_token: "r", access_token: "a", device_id: "0123456789abcdef0123456789abcdef" }) }],
  }, env)

  // Root has a good folder G (sorts after P by fid) and a poison folder P; G holds 3 photos.
  const calls: string[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: any) => {
    const u = new URL(String(input)), fid = u.searchParams.get("parent_fid") || ""
    calls.push(u.pathname + ":" + fid)
    const ok = (data: any) => new Response(JSON.stringify({ status: 0, errno: 0, data }), { headers: { "content-type": "application/json" } })
    if (u.pathname.endsWith("/file") && fid === "0") return ok({ total_count: 2, files: [
      { fid: "P0000poison", filename: "deleted-album", isdir: 1 }, { fid: "Z0000good", filename: "album", isdir: 1 }] })
    if (u.pathname.endsWith("/file") && fid === "P0000poison") return new Response(JSON.stringify({ status: 404, errno: 41011, error_info: "file not exist" }), { headers: { "content-type": "application/json" } })
    if (u.pathname.endsWith("/file") && fid === "Z0000good") return ok({ total_count: 3, files: [1, 2, 3].map(i => (
      { fid: "img" + i, filename: "IMG_2024010" + i + ".jpg", isdir: 0, size: 1000, created_at: 1704067200000, updated_at: 1704067200000 })) })
    if (u.pathname.endsWith("/user")) return ok({ user_id: "u1", nickname: "x" })
    return ok({})
  }) as any

  const quiet = console.warn; console.warn = () => {}
  const log: any[] = []
  try {
    // UTC 01:05 .. 03:55 on one day; :00/:15/:30/:45 are "recent" slots, the rest are full-lane slots.
    for (let m = 65; m < 600; m += 5) {
      const tick = Date.UTC(2026, 11, 8, 0, m)
      t.mock.timers.setTime(tick + 1000)
      try { await runGalleryCron(env, tick) } catch {}
      const safe = (q: string) => { try { return sql.prepare(q).get() as any || {} } catch { return {} } }; const b: any = safe("SELECT write_units, pages FROM private_gallery_budget")
      const q: any = safe("SELECT group_concat(fid||':'||done||':'||page, ' ') AS q FROM private_gallery_queue")
      const n: any = safe("SELECT count(*) AS n FROM private_gallery_items"); const st: any = safe("SELECT error, pages, done FROM private_gallery_state")
      log.push({ utc: new Date(tick).toISOString().slice(11, 16), write_units: b.write_units, items: n.n, err: st.error, queue: q.q })
    }
  } finally { globalThis.fetch = realFetch; console.warn = quiet }
  console.log(JSON.stringify(log.filter((_, i) => i % 12 === 0 || i === log.length - 1), null, 0))
  const last = log[log.length - 1]
  console.log("poison listings attempted:", calls.filter(c => c.endsWith("P0000poison")).length, "good listings:", calls.filter(c => c.endsWith("Z0000good")).length)
  // Invariant we WANT: a single failing folder neither blocks other folders nor consumes the day's budget.
  assert.ok(last.items === 3, "good folder never indexed: items=" + last.items)
  assert.ok(last.write_units < 40000 - 1600, "daily write budget exhausted by failures: write_units=" + last.write_units)
})
