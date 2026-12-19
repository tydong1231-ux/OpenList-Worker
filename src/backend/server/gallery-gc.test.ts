import assert from "node:assert/strict"
import { test } from "node:test"
import { DatabaseSync } from "node:sqlite"
import {
  GALLERY_GC_KEEP_DAYS,
  GALLERY_GC_STALE_DAYS,
  GALLERY_GC_WRITE_LIMIT,
  collectGalleryGarbage,
  galleryGcItemsSql,
  galleryGcQueueSql,
  galleryGcStaleItemsSql,
  galleryGcStaleQueueSql,
  galleryGcStaleScopeSql,
  gallerySchema,
} from "./gallery-memory"
import { DAY, START, fakeD1, one, photos, simulate, type Upstream } from "./gallery-sim.testkit"

/**
 * Audit invariant I-6: D1 rows stay O(current files). Nothing deleted from the
 * gallery tables before, so every pass left its unseen files and its whole
 * queue behind, and a changed access list left an entire stale scope.
 *
 * Properties: garbage collection never removes a row a reader can see (an item
 * or queue row at or above its scope's visible epoch, or anything of a scope
 * that is current, recently scanned or leased), and repeated runs remove all
 * of the rest, a bounded number per run, charged to the write budget.
 */

const NOW = Date.UTC(2026, 11, 8, 3, 0)
const day = (offset: number) => new Date(NOW - offset * DAY).toISOString().slice(0, 10)

function mulberry32(seed: number) {
  return () => {
    seed |= 0
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function database() {
  const sql = new DatabaseSync(":memory:")
  for (const s of gallerySchema) sql.exec(s)
  sql.exec("CREATE TABLE private_gallery_stats (scope TEXT PRIMARY KEY, signature TEXT NOT NULL, updated_at INTEGER NOT NULL, payload TEXT NOT NULL)")
  sql.exec("CREATE TABLE private_gallery_read_budget (day TEXT PRIMARY KEY, units INTEGER NOT NULL)")
  sql.exec("CREATE TABLE private_gallery_thumbnail_plan (scope TEXT NOT NULL,folder TEXT NOT NULL,updated_at INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(scope,folder))")
  return sql
}

type Scope = { scope: string; epoch: number; done: number; leased: boolean; day: string }

function populate(sql: DatabaseSync, rand: () => number) {
  const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)]
  const scopes: Scope[] = ["cur", "o1", "o2", "o3"].map((scope) => ({
    scope,
    epoch: 1 + Math.floor(rand() * 4),
    done: rand() < 0.5 ? 1 : 0,
    leased: rand() < 0.2,
    day: pick(["", day(0), day(GALLERY_GC_STALE_DAYS - 1), day(GALLERY_GC_STALE_DAYS), day(GALLERY_GC_STALE_DAYS + 40)]),
  }))
  const addS = sql.prepare("INSERT INTO private_gallery_state(scope,epoch,done,lease,lease_until,day) VALUES(?,?,?,?,?,?)")
  const addI = sql.prepare("INSERT INTO private_gallery_items(scope,epoch,fid,full_path,folder,name,kind,day,date_source,size,tag,thumb_enc,shuffle) VALUES(?,?,?,?,?,?,?,?,'name',1,'','',?)")
  const addQ = sql.prepare("INSERT INTO private_gallery_queue(scope,epoch,fid,path,depth,done,recent_due) VALUES(?,?,?,?,?,?,?)")
  for (const s of scopes) {
    // An expired lease is as good as none.
    addS.run(s.scope, s.epoch, s.done, s.leased || rand() < 0.3 ? "L" : "", s.leased ? NOW + 60000 : NOW - 60000, s.day)
    const items = Math.floor(rand() * 260)
    for (let i = 0; i < items; i++) {
      addI.run(s.scope, 1 + Math.floor(rand() * s.epoch), "f" + i, "/p/" + i, "/p", "n" + i + ".jpg", rand() < 0.2 ? "video" : "image", "2025-0" + (1 + (i % 9)) + "-01", Math.floor(rand() * 1e9))
    }
    for (let e = 1; e <= s.epoch; e++) {
      const n = Math.floor(rand() * 140)
      for (let i = 0; i < n; i++) addQ.run(s.scope, e, i === 0 ? "0" : "d" + i, "/p/" + i, 1, Math.floor(rand() * 3), Math.floor(rand() * 1e6) - 5e5)
    }
    if (rand() < 0.8) sql.prepare("INSERT INTO private_gallery_stats VALUES(?,?,?,?)").run(s.scope, "sig", NOW, "[]")
    if (rand() < 0.5) sql.prepare("INSERT INTO private_gallery_thumbnail_plan VALUES(?,?,?,?)").run(s.scope, "/p", NOW, "[]")
  }
  for (const d of [0, 1, GALLERY_GC_KEEP_DAYS - 1, GALLERY_GC_KEEP_DAYS + 1, 400]) {
    if (d === 0) continue
    sql.prepare("INSERT INTO private_gallery_budget(day,pages,write_units) VALUES(?,1,7)").run(day(d))
    sql.prepare("INSERT INTO private_gallery_read_budget(day,units) VALUES(?,7)").run(day(d))
  }
  return scopes
}

const visibleOf = (s: Scope) => Math.max(1, s.epoch - (s.done ? 0 : 1))
const stale = (s: Scope) => s.scope !== "cur" && s.day !== "" && s.day <= day(GALLERY_GC_STALE_DAYS) && !s.leased
const dump = (sql: DatabaseSync, table: string, scope: string) =>
  (sql.prepare("SELECT * FROM " + table + " WHERE scope=? ORDER BY 1,2,3").all(scope) as any[]).map((r) => JSON.stringify(r))

test("garbage collection removes exactly the invisible rows, a bounded number per run", async () => {
  const LIMIT = 37 // small, so that most cases need several runs
  const kinds = { currentGarbage: 0, currentLeased: 0, staleScope: 0, keptScope: 0, fullBatch: 0 }
  for (let seed = 1; seed <= 150; seed++) {
    const rand = mulberry32(seed)
    const sql = database()
    const scopes = populate(sql, rand)
    const cur = scopes[0]
    const db = fakeD1(sql)
    const before = Object.fromEntries(scopes.map((s) => [s.scope, ["private_gallery_items", "private_gallery_queue", "private_gallery_state", "private_gallery_stats", "private_gallery_thumbnail_plan"].map((t) => dump(sql, t, s.scope))]))
    const expectItems = (sql.prepare("SELECT fid,epoch FROM private_gallery_items WHERE scope='cur' AND (epoch>=? OR ?) ORDER BY fid").all(visibleOf(cur), cur.leased ? 1 : 0) as any[]).map((r) => r.fid + "@" + r.epoch)
    const expectQueue = Number(one(sql, "SELECT count(*) AS n FROM private_gallery_queue WHERE scope='cur' AND (epoch>=? OR ?)", visibleOf(cur), cur.leased ? 1 : 0).n)
    if (cur.leased) kinds.currentLeased++
    else if (expectItems.length < Number(one(sql, "SELECT count(*) AS n FROM private_gallery_items WHERE scope='cur'").n)) kinds.currentGarbage++

    let charged = 0
    for (let run = 0; run < 200; run++) {
      const r: any = await collectGalleryGarbage({ db, scope: "cur" }, NOW, LIMIT)
      assert.ok(r, "runs under the write limit")
      for (const k of ["items", "queue", "stale_items", "stale_queue"]) {
        assert.ok(r[k] <= LIMIT, k + " bounded per run")
        if (r[k] === LIMIT) kinds.fullBatch++
      }
      charged += r.rows_written
      if (!r.rows_written) break
    }
    // Visible rows of the current scope are untouched; its garbage is gone.
    assert.deepEqual((sql.prepare("SELECT fid,epoch FROM private_gallery_items WHERE scope='cur' ORDER BY fid").all() as any[]).map((r) => r.fid + "@" + r.epoch), expectItems, "seed " + seed)
    assert.equal(Number(one(sql, "SELECT count(*) AS n FROM private_gallery_queue WHERE scope='cur'").n), expectQueue, "seed " + seed)
    for (const s of scopes.slice(1)) {
      const after = ["private_gallery_items", "private_gallery_queue", "private_gallery_state", "private_gallery_stats", "private_gallery_thumbnail_plan"].map((t) => dump(sql, t, s.scope))
      if (stale(s)) {
        kinds.staleScope++
        assert.deepEqual(after, [[], [], [], [], []], "stale scope removed entirely, seed " + seed)
      } else {
        kinds.keptScope++
        assert.deepEqual(after, before[s.scope], "other scope untouched, seed " + seed)
      }
    }
    // Old budget rows go; today's row carries exactly the rows GC wrote.
    const days = (t: string) => (sql.prepare("SELECT day FROM " + t + " ORDER BY day DESC").all() as any[]).map((r) => r.day)
    assert.deepEqual(days("private_gallery_read_budget"), [day(1), day(GALLERY_GC_KEEP_DAYS - 1)])
    assert.deepEqual(days("private_gallery_budget").filter((d) => d !== day(0)), [day(1), day(GALLERY_GC_KEEP_DAYS - 1)])
    assert.equal(Number(one(sql, "SELECT write_units FROM private_gallery_budget WHERE day=?", day(0)).write_units || 0), charged)
  }
  for (const [k, n] of Object.entries(kinds)) assert.ok(n >= 15, `${k} exercised ${n} times`)
})

test("garbage collection waits while half the day's write budget is spent", async () => {
  const sql = database()
  populate(sql, mulberry32(7))
  sql.prepare("UPDATE private_gallery_state SET epoch=3,done=1,lease='' WHERE scope='cur'").run()
  sql.prepare("INSERT INTO private_gallery_budget(day,pages,write_units) VALUES(?,0,?)").run(day(0), GALLERY_GC_WRITE_LIMIT + 1)
  const items = Number(one(sql, "SELECT count(*) AS n FROM private_gallery_items").n)
  assert.equal(await collectGalleryGarbage({ db: fakeD1(sql), scope: "cur" }, NOW), null)
  assert.equal(Number(one(sql, "SELECT count(*) AS n FROM private_gallery_items").n), items)
})

test("every garbage lookup is an index search, never a table scan", () => {
  const sql = database()
  const plans = [galleryGcItemsSql, galleryGcQueueSql, galleryGcStaleItemsSql, galleryGcStaleQueueSql].map((q) =>
    (sql.prepare("EXPLAIN QUERY PLAN " + q).all(...Array(q.split("?").length - 1).fill(1)) as any[]).map((r) => r.detail),
  )
  for (const plan of plans) {
    assert.ok(plan.some((d) => /SEARCH (private_gallery_items|private_gallery_queue) USING (COVERING )?INDEX/.test(d)), plan.join(" | "))
    assert.ok(!plan.some((d) => /^SCAN (private_gallery_items|private_gallery_queue)\b/.test(d)), plan.join(" | "))
  }
  assert.match(plans[0].join(" "), /private_gallery_shuffle \(scope=\? AND epoch<\?\)/)
  assert.match(plans[1].join(" "), /private_gallery_queue_next \(scope=\? AND epoch<\?\)/)
  const stalePlan = (sql.prepare("EXPLAIN QUERY PLAN " + galleryGcStaleScopeSql).all("a", "b", 1) as any[]).map((r) => r.detail).join(" ")
  assert.match(stalePlan, /private_gallery_state/)
})

test("over a real weekly pass, the photos and folders that disappeared are collected and nothing visible is", async (t) => {
  const gone = { from: START + DAY - 3600000 }
  const upstream: Upstream = (fid, now) => {
    const after = now >= gone.from
    if (fid === "0") return [{ fid: "A0000album", filename: "album-a", isdir: 1 }, ...(after ? [] : [{ fid: "B0000album", filename: "album-b", isdir: 1 }])]
    if (fid === "A0000album") return photos("a", after ? 4 : 7)
    if (fid === "B0000album") return after ? null : photos("b", 5)
    return null
  }
  const logs: any[] = []
  let midPass: any = null
  const { sql } = await simulate(
    t,
    upstream,
    4,
    (tick, db) => {
      if (tick === START + DAY + 3600000) db.exec("UPDATE private_gallery_state SET completed_at=completed_at-" + 7 * DAY) // the weekly pass is due
      const s = one(db, "SELECT epoch,done FROM private_gallery_state")
      if (!midPass && Number(s.epoch) === 2 && !Number(s.done)) {
        // While the second pass runs, the first pass's photos stay visible.
        midPass = { tick, visible: Number(one(db, "SELECT count(*) AS n FROM private_gallery_items WHERE epoch>=1").n) }
      }
    },
    { onLog: (args) => String(args[0]).includes("[GalleryGC]") && logs.push(args[1]) },
  )
  const state = one(sql, "SELECT * FROM private_gallery_state")
  assert.equal(Number(state.epoch), 2)
  assert.equal(Number(state.done), 1, "the second pass completed")
  assert.ok(midPass && midPass.visible === 12, "nothing visible was collected during the pass")
  assert.deepEqual(
    (sql.prepare("SELECT fid FROM private_gallery_items ORDER BY fid").all() as any[]).map((r) => r.fid),
    (photos("a", 4) as any[]).map((f) => f.fid).sort(),
    "the three removed photos and the removed album's five are gone",
  )
  assert.equal(Number(one(sql, "SELECT count(*) AS n FROM private_gallery_queue WHERE epoch<2").n), 0, "the first pass's queue is gone")
  assert.ok(logs.length >= 1 && logs.every((r) => r.rows_written > 0))
  // Collection itself writes only the rows it removes.
  const collected = logs.reduce((n, r) => n + Number(r.rows_written || 0), 0)
  assert.ok(collected < 60, `collection wrote ${collected} rows`)
  // Routine re-checks of the two hot albums every five minutes and the root
  // every half hour cost about 8,000 units a day; the pass and collection add little.
  for (let d = 0; d < 4; d++) {
    const units = Number(one(sql, "SELECT write_units FROM private_gallery_budget WHERE day=?", new Date(START + d * DAY).toISOString().slice(0, 10)).write_units || 0)
    assert.ok(units < 10000, `day ${d + 1} charged ${units} write units`)
  }
})
