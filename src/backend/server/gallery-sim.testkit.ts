import { DatabaseSync } from "node:sqlite"
import { saveDb, setDbRequestScopeProvider } from "../internal/model/db"
import { runGalleryCron } from "./gallery-memory"

/**
 * Shared harness for gallery cron tests: the real runGalleryCron on node:sqlite
 * behind a minimal D1 shim, with a fake Quark TV listing API, driven through
 * every scheduled tick (UTC 01:00-16:55, every five minutes) of N days.
 */

export const DAY = 24 * 3600000
export const START = Date.UTC(2026, 11, 8)
export const ROOT = "/夸克网盘"

/** gate: awaited before every D1 call (lets a test interleave callers); onExec: sees every statement run. */
export type D1Hooks = { gate?: () => Promise<void>; onExec?: (q: string, args: any[]) => void }

export function fakeD1(sql: DatabaseSync, hooks: D1Hooks = {}) {
  const exec = (q: string, args: any[]) => {
    hooks.onExec?.(q, args)
    const st = sql.prepare(q)
    const params = args.map((a) => (typeof a === "boolean" ? Number(a) : a === undefined ? null : a))
    if (/^\s*(SELECT|WITH|PRAGMA)/i.test(q) && !/\b(INSERT|UPDATE|DELETE)\b/i.test(q)) {
      const rows = st.all(...params) as any[]
      return { results: rows, meta: { rows_read: rows.length, rows_written: 0, changes: 0 } }
    }
    const r = st.run(...params)
    return { results: [], meta: { rows_read: 0, rows_written: Number(r.changes), changes: Number(r.changes) } }
  }
  const statement = (q: string, args: any[] = []): any => ({
    bind: (...a: any[]) => statement(q, a),
    all: async () => {
      await hooks.gate?.()
      return exec(q, args)
    },
    first: async (col?: string) => {
      await hooks.gate?.()
      const r = exec(q, args).results[0] ?? null
      return r && col ? r[col] : r
    },
    run: async () => {
      await hooks.gate?.()
      return exec(q, args)
    },
    raw: async () => {
      await hooks.gate?.()
      return exec(q, args).results.map((r: any) => Object.values(r))
    },
    q,
    args,
  })
  return {
    prepare: (q: string) => statement(q),
    batch: async (list: any[]) => {
      await hooks.gate?.()
      sql.exec("BEGIN")
      try {
        const out = list.map((s) => exec(s.q, s.args))
        sql.exec("COMMIT")
        return out
      } catch (e) {
        sql.exec("ROLLBACK")
        throw e
      }
    },
    exec: async (q: string) => {
      sql.exec(q)
      return { count: 1 }
    },
  }
}

export const photos = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => ({
    fid: prefix + i,
    filename: "IMG_2024010" + (i + 1) + ".jpg",
    isdir: 0,
    size: 1000,
    created_at: 1704067200000,
    updated_at: 1704067200000,
  }))

/** What the fake upstream answers for a folder listing at a given time; null = request rejected. */
export type Upstream = (fid: string, now: number, ctx: { sql: DatabaseSync; lane: "full" | "recent" }) => any[] | null

export async function simulate(
  t: any,
  upstream: Upstream,
  days: number,
  onTick?: (tick: number, sql: DatabaseSync, env: any) => unknown,
  hooks: { onLog?: (args: any[]) => void; onExec?: (q: string, args: any[]) => void } = {},
) {
  t.mock.timers.enable({ apis: ["Date"], now: START })
  const sql = new DatabaseSync(":memory:")
  const env: any = {
    DB: fakeD1(sql, { onExec: hooks.onExec }),
    DB_DRIVER: "d1",
    DB_FORMAT: "sql",
    DB_CIPHER: "none",
    JWT_SECRET: "0123456789abcdef0123456789abcdef",
  }
  setDbRequestScopeProvider(() => ({ env, pending: new WeakMap() }) as any)
  await saveDb(
    {
      settings: [],
      metas: [],
      shares: [],
      users: [{ id: 1, username: "admin", role: 2, disabled: false, base_path: "/", permission: 0 }],
      storages: [
        {
          id: 1,
          mount_path: ROOT,
          driver: "Quark_UC_TV",
          order: 0,
          disabled: false,
          modified: "2026-11-24T09:19:21.522Z",
          addition: JSON.stringify({
            root_folder_path: "/",
            refresh_token: "r",
            access_token: "a",
            device_id: "0123456789abcdef0123456789abcdef",
          }),
        },
      ],
    },
    env,
  )

  const listings: { fid: string; at: number; lane: string }[] = []
  const json = (body: any) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })
  const realFetch = globalThis.fetch
  const realWarn = console.warn
  const realLog = console.log
  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith("/file")) {
      const fid = url.searchParams.get("parent_fid") || ""
      const lane = url.searchParams.get("order_by") === "3" ? "recent" : "full"
      listings.push({ fid, at: Date.now(), lane })
      const files = upstream(fid, Date.now(), { sql, lane })
      if (!files) return json({ status: 404, errno: 41011, error_info: "file not exist" })
      return json({ status: 0, errno: 0, data: { total_count: files.length, files } })
    }
    if (url.pathname.endsWith("/user")) return json({ status: 0, errno: 0, data: { user_id: "u1", nickname: "x" } })
    return json({ status: 0, errno: 0, data: {} })
  }) as typeof fetch
  console.warn = () => {}
  console.log = (...args: any[]) => hooks.onLog?.(args)
  try {
    // Every cron tick (UTC 01:00-16:55, every five minutes) of each simulated day.
    for (let d = 0; d < days; d++) {
      for (let m = 60; m < 17 * 60; m += 5) {
        const tick = START + d * DAY + m * 60000
        t.mock.timers.setTime(tick + 1000)
        try {
          await runGalleryCron(env, tick)
        } catch {}
        await onTick?.(tick, sql, env)
      }
    }
  } finally {
    globalThis.fetch = realFetch
    console.warn = realWarn
    console.log = realLog
  }
  return { sql, listings, env }
}

export const one = (sql: DatabaseSync, q: string, ...args: any[]) => (sql.prepare(q).get(...args) as any) || {}
export const folder = (sql: DatabaseSync, fid: string) => one(sql, "SELECT * FROM private_gallery_queue WHERE fid=? ORDER BY epoch DESC LIMIT 1", fid)
