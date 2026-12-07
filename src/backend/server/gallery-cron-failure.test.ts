import assert from "node:assert/strict"
import { test } from "node:test"
import { DatabaseSync } from "node:sqlite"
import { saveDb, setDbRequestScopeProvider } from "../internal/model/db"
import { runGalleryCron, galleryProgressSql, galleryRetryDelay } from "./gallery-memory"

/**
 * Regression for audit invariant I-5 (full-lane liveness and the daily write budget),
 * driven through the real cron entry point on node:sqlite with a fake Quark TV API.
 *
 * Before the fix, a queued folder whose listing always failed was retried on every
 * 5-minute tick, kept its 1,600-unit reservation each time (38,454 of 40,000 units
 * gone by 03:55 UTC) and, sorting first, starved the folders behind it.
 */

const DAY = 24 * 3600000
const START = Date.UTC(2026, 11, 8)
const ROOT = "/夸克网盘"
const POISON = "P0000poison"
const GOOD = "Z0000good"

function fakeD1(sql: DatabaseSync) {
  const exec = (q: string, args: any[]) => {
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
    all: async () => exec(q, args),
    first: async (col?: string) => {
      const r = exec(q, args).results[0] ?? null
      return r && col ? r[col] : r
    },
    run: async () => exec(q, args),
    raw: async () => exec(q, args).results.map((r: any) => Object.values(r)),
    q,
    args,
  })
  return {
    prepare: (q: string) => statement(q),
    batch: async (list: any[]) => {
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

const photos = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => ({
    fid: prefix + i,
    filename: "IMG_2024010" + (i + 1) + ".jpg",
    isdir: 0,
    size: 1000,
    created_at: 1704067200000,
    updated_at: 1704067200000,
  }))

/** What the fake upstream answers for a folder listing at a given time; null = request rejected. */
type Upstream = (fid: string, now: number, ctx: { sql: DatabaseSync; lane: "full" | "recent" }) => any[] | null

async function simulate(t: any, upstream: Upstream, days: number, onTick?: (tick: number, sql: DatabaseSync) => void) {
  t.mock.timers.enable({ apis: ["Date"], now: START })
  const sql = new DatabaseSync(":memory:")
  const env: any = {
    DB: fakeD1(sql),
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
  console.log = () => {}
  try {
    // Every cron tick (UTC 01:00-16:55, every five minutes) of each simulated day.
    for (let d = 0; d < days; d++) {
      for (let m = 60; m < 17 * 60; m += 5) {
        const tick = START + d * DAY + m * 60000
        t.mock.timers.setTime(tick + 1000)
        try {
          await runGalleryCron(env, tick)
        } catch {}
        onTick?.(tick, sql)
      }
    }
  } finally {
    globalThis.fetch = realFetch
    console.warn = realWarn
    console.log = realLog
  }
  return { sql, listings }
}

const one = (sql: DatabaseSync, q: string, ...args: any[]) => (sql.prepare(q).get(...args) as any) || {}
const folder = (sql: DatabaseSync, fid: string) => one(sql, "SELECT * FROM private_gallery_queue WHERE fid=? ORDER BY epoch DESC LIMIT 1", fid)
const unitsOn = (sql: DatabaseSync, day: number) =>
  Number(one(sql, "SELECT write_units FROM private_gallery_budget WHERE day=?", new Date(START + day * DAY).toISOString().slice(0, 10)).write_units || 0)

test("retry delay doubles per consecutive failure from the old fixed retry and caps at a day", () => {
  assert.equal(galleryRetryDelay(1, false), 5 * 60000)
  assert.equal(galleryRetryDelay(1, true), 30 * 60000)
  for (let n = 1; n < 40; n++) {
    for (const recent of [false, true]) {
      const d = galleryRetryDelay(n, recent)
      assert.ok(d >= galleryRetryDelay(n - 1 || 1, recent) && d <= DAY, `n=${n} recent=${recent}`)
    }
  }
  assert.equal(galleryRetryDelay(40, false), DAY)
  assert.equal(galleryRetryDelay(0, false), 5 * 60000)
  assert.equal(galleryRetryDelay(Number.NaN, true), 30 * 60000)
})

test("a folder whose listing always fails backs off, refunds its reservation, does not starve its sibling, and is parked so the pass completes", async (t) => {
  const budgetAt = new Map<number, number>()
  let claimSeen: any = null
  const { sql, listings } = await simulate(
    t,
    (fid, now, ctx) => {
      // At the moment of the first full-lane listing of the good folder, the claim
      // has already counted the attempt and backed the folder off: an invocation
      // that died right here would not be retried on the next tick.
      if (fid === GOOD && !claimSeen && ctx.lane === "full") claimSeen = { ...folder(ctx.sql, GOOD), now }
      if (fid === "0") return [
        { fid: POISON, filename: "deleted-album", isdir: 1 },
        { fid: GOOD, filename: "album", isdir: 1 },
      ]
      if (fid === GOOD) return photos("img", 3)
      return null
    },
    1,
    (tick, db) => budgetAt.set(tick, Number(one(db, "SELECT write_units FROM private_gallery_budget").write_units || 0)),
  )

  const poisonAttempts = listings.filter((l) => l.fid === POISON)
  const items = Number(one(sql, "SELECT count(*) AS n FROM private_gallery_items").n)
  const state = one(sql, "SELECT * FROM private_gallery_state")
  const poison = folder(sql, POISON)
  const progress = one(sql, galleryProgressSql, state.scope, state.epoch)

  assert.equal(items, 3, "the good folder is indexed")
  const firstGood = listings.find((l) => l.fid === GOOD)!
  assert.ok(firstGood.at < START + 2 * 3600000, "the good folder is reached within the first hour, not starved")
  assert.ok(poisonAttempts.length <= 12, `bounded retries, got ${poisonAttempts.length}`)
  // Exponential backoff: within each lane the gap between attempts never shrinks.
  for (const lane of ["full", "recent"]) {
    const at = poisonAttempts.filter((a) => a.lane === lane).map((a) => a.at)
    const gaps = at.slice(1).map((x, i) => x - at[i])
    for (let i = 1; i < gaps.length; i++) assert.ok(gaps[i] >= gaps[i - 1], `${lane} gaps ${gaps.map((g) => g / 60000)}`)
  }

  // Refund: the first failed attempt costs its real rows, not the 1,600 reserve.
  const firstFail = poisonAttempts[0].at - 1000
  const before = budgetAt.get(firstFail - 5 * 60000)!
  const after = budgetAt.get(firstFail)!
  assert.ok(after - before < 100, `failed attempt charged ${after - before} write units`)
  assert.ok(unitsOn(sql, 0) < 2000, `whole day charged ${unitsOn(sql, 0)} write units`)

  // Death safety: the claim itself recorded the attempt and pushed next_check out.
  assert.ok(claimSeen, "observed the full-lane claim of the good folder")
  assert.equal(Number(claimSeen.failures), 1)
  assert.equal(Number(claimSeen.next_check), claimSeen.now + 5 * 60000)
  assert.equal(Number(folder(sql, GOOD).failures), 0, "success resets the counter")
  assert.equal(Number(folder(sql, GOOD).next_check), 0)

  // Liveness: parked after PARK_AFTER failures (root still lists), pass complete.
  assert.equal(Number(poison.done), 2, "poison folder parked")
  assert.ok(Number(poison.failures) >= 8)
  assert.equal(Number(state.done), 1, "full pass completed despite the unreadable folder")
  assert.ok(Number(state.completed_at) > 0)
  assert.equal(Number(progress.directories_skipped), 1)
  assert.equal(Number(progress.directories_done), 2)
})

test("an outage that also fails the root never parks folders or completes the pass, and recovery needs no repair", async (t) => {
  const outage = { from: START + 68 * 60000, to: START + 3 * DAY }
  const upstream: Upstream = (fid, now) => {
    if (now >= outage.from && now < outage.to) return null
    if (fid === "0") return [
      { fid: "A0000album", filename: "album-a", isdir: 1 },
      { fid: "B0000album", filename: "album-b", isdir: 1 },
    ]
    if (fid === "A0000album") return photos("a", 3)
    if (fid === "B0000album") return photos("b", 2)
    return null
  }
  let duringOutage: any = null
  const { sql } = await simulate(t, upstream, 4, (tick, db) => {
    if (tick === outage.to - DAY + 16 * 3600000 + 55 * 60000) {
      duringOutage = {
        parked: Number(one(db, "SELECT count(*) AS n FROM private_gallery_queue WHERE done=2").n),
        state: one(db, "SELECT done, completed_at FROM private_gallery_state"),
        failures: (db.prepare("SELECT fid, failures FROM private_gallery_queue").all() as any[]).map((r) => Number(r.failures)),
      }
    }
  })
  assert.ok(duringOutage, "sampled the last tick of the outage")
  assert.equal(duringOutage.parked, 0, "no folder is parked while the root cannot be listed")
  assert.equal(Number(duringOutage.state.done), 0, "the pass is not completed by an outage")
  assert.ok(Math.max(...duringOutage.failures) >= 8, "folders did reach the parking threshold")
  for (let d = 0; d < 3; d++) assert.ok(unitsOn(sql, d) < 2000, `day ${d + 1} charged ${unitsOn(sql, d)} write units`)

  const state = one(sql, "SELECT * FROM private_gallery_state")
  const progress = one(sql, galleryProgressSql, state.scope, state.epoch)
  assert.equal(Number(state.done), 1, "the pass completes within a day of recovery")
  assert.equal(Number(progress.directories_skipped), 0)
  assert.equal(Number(one(sql, "SELECT count(*) AS n FROM private_gallery_items").n), 5)
})
