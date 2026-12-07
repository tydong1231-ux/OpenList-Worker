// @ts-nocheck -- audit probe (node:sqlite + test-only fakes, no fast-check); kept out of `pnpm lint`.
// Model-based check of the real gallery cron (runGalleryCron → scanStep) on node:sqlite + a fake Quark TV API.
// Measurement only: worker-side JS CPU per cron tick (SQLite time excluded) while indexing 100-photo pages.
import { test } from "node:test"
import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { saveDb, setDbRequestScopeProvider } from "../../../src/backend/internal/model/db"
import { runGalleryCron } from "../../../src/backend/server/gallery-memory"

function fakeD1(sql: DatabaseSync) {
  const exec = (q: string, args: any[], mode: "all" | "first" | "run") => { const c0 = process.cpuUsage(); try { return exec0(q, args, mode) } finally { const d = process.cpuUsage(c0); (globalThis as any).__sqlUs = ((globalThis as any).__sqlUs || 0) + d.user + d.system } }
  const exec0 = (q: string, args: any[], mode: "all" | "first" | "run") => {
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


test("cpu per cron tick (worker-side JS only)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 8, 1, 0) })
  const sql = new DatabaseSync(":memory:")
  const env: any = { DB: fakeD1(sql), DB_DRIVER: "d1", DB_FORMAT: "sql", DB_CIPHER: "aes-256-gcm", JWT_SECRET: "0123456789abcdef0123456789abcdef" }
  setDbRequestScopeProvider(() => ({ env, pending: new WeakMap() }) as any)
  await saveDb({ settings: [], metas: [], shares: [], users: [{ id: 1, username: "admin", role: 2, disabled: false, base_path: "/", permission: 0 }],
    storages: [{ id: 1, mount_path: "/夸克网盘", driver: "Quark_UC_TV", order: 0, disabled: false, modified: "2026-11-24T09:19:21.522Z",
      addition: JSON.stringify({ root_folder_path: "/", refresh_token: "r", access_token: "a", device_id: "0123456789abcdef0123456789abcdef" }) }] }, env)
  const thumb = (i: number) => "https://video-thumbnail.quark.cn/" + "x".repeat(40) + "/" + i + "?auth_key=" + "a".repeat(120) + "&sp=" + "b".repeat(300) + "&token=" + "c".repeat(200)
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: any) => {
    const u = new URL(String(input)), fid = u.searchParams.get("parent_fid") || "", pi = Number(u.searchParams.get("page_index") || 0)
    const ok = (data: any) => new Response(JSON.stringify({ status: 0, errno: 0, data }), { headers: { "content-type": "application/json" } })
    if (fid === "0") return ok({ total_count: 1, files: [{ fid: "F0001", filename: "DCIM", isdir: 1 }] })
    if (fid === "F0001") return ok({ total_count: 1000, files: Array.from({ length: 100 }, (_, k) => { const i = pi * 100 + k; return { fid: "m" + String(i).padStart(30, "0"), filename: "IMG_20240" + (1 + (i % 9)) + "1" + (i % 3) + "_" + i + ".HEIC", isdir: 0, size: 2000000 + i, created_at: 1704067200000 + i * 1000, updated_at: 1704067200000 + i * 1000, thumbnail_url: thumb(i) } }) })
    return ok({})
  }) as any
  const quiet = [console.warn, console.log]; console.warn = () => {}; console.log = () => {}
  const out: any[] = []
  try {
    for (let m = 65; m < 65 + 5 * 14; m += 5) {
      const tt = Date.UTC(2026, 11, 8, 0, m); t.mock.timers.setTime(tt + 1000)
      ;(globalThis as any).__sqlUs = 0
      const c0 = process.cpuUsage(), w0 = performance.now()
      await runGalleryCron(env, tt)
      const d = process.cpuUsage(c0), total = d.user + d.system, sqlUs = (globalThis as any).__sqlUs
      let n: any = {}; try { n = sql.prepare("SELECT count(*) n FROM private_gallery_items").get() } catch {}
      out.push({ utc: new Date(tt).toISOString().slice(11, 16), items: n.n, js_ms: +((total - sqlUs) / 1000).toFixed(1), sqlite_ms: +(sqlUs / 1000).toFixed(1) })
    }
  } finally { globalThis.fetch = realFetch; console.warn = quiet[0]; console.log = quiet[1] }
  console.log(JSON.stringify(out))
})
