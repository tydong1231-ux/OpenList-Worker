import assert from "node:assert/strict"
import { test } from "node:test"
import { DatabaseSync } from "node:sqlite"
import { galleryCompleteFullSql, galleryStatsMonths, refreshGalleryStats } from "./gallery-memory"
import { DAY, START, fakeD1, one, simulate, type Upstream } from "./gallery-sim.testkit"

/**
 * Audit P-2: a stats refresh recounts only the months that scans marked dirty,
 * instead of a GROUP BY over every photo (126k rows per refresh in production).
 *
 * The invariant checked throughout: whenever the stats row claims to describe
 * the current state (its signature equals the state's), its payload equals a
 * full recount at the visible epoch. Stats may lag; they may never be wrong
 * while claiming to be current.
 */

const SCOPE = "s"
const DAYS = ["2026-11-03", "2026-11-20", "2026-10-05", "0000-00-00"]
const KINDS = ["image", "video"]
const TAGS = ["", "cat"]

type Row = { epoch: number; day: string; kind: string; tag: string }
const ZERO = JSON.stringify(KINDS.map(() => [0, 0]))

/** month -> per-kind [n, tagged] over the visible rows, as the stats payload counts them. */
function totals(rows: Row[], visible: number) {
  const out = new Map<string, string>()
  for (const month of new Set(rows.map((r) => r.day.slice(0, 7)))) {
    const inMonth = rows.filter((r) => r.day.slice(0, 7) === month && r.epoch >= visible)
    out.set(month, JSON.stringify(KINDS.map((k) => [inMonth.filter((r) => r.kind === k).length, inMonth.filter((r) => r.kind === k && r.tag).length])))
  }
  return out
}

test("an upsert marks exactly the months whose totals it changes", () => {
  for (const visible of [1, 2]) {
    const prevs: (Row | undefined)[] = [undefined]
    for (const epoch of [visible - 1, visible]) for (const day of DAYS) for (const kind of KINDS) for (const tag of TAGS) prevs.push({ epoch, day, kind, tag })
    for (const prev of prevs) {
      // A written row always carries the scan's epoch, which is visible.
      for (const epoch of [visible, visible + 1]) for (const day of DAYS) for (const kind of KINDS) for (const tag of TAGS) {
        const before = totals(prev ? [prev] : [], visible)
        const after = totals([{ epoch, day, kind, tag }], visible)
        const changed = [...new Set([...before.keys(), ...after.keys()])].filter((m) => (before.get(m) ?? ZERO) !== (after.get(m) ?? ZERO))
        const marked = galleryStatsMonths(prev, day, kind, tag, visible)
        assert.equal(new Set(marked).size, marked.length, "no duplicates")
        assert.deepEqual([...marked].sort(), changed.sort(), JSON.stringify({ visible, prev, epoch, day, kind, tag }))
      }
    }
  }
})

// --- A minimal gallery schema: the columns the stats and completion SQL touch. ---

function database(months: string[], perMonth: number) {
  const sql = new DatabaseSync(":memory:")
  sql.exec(`CREATE TABLE private_gallery_state(scope TEXT PRIMARY KEY, epoch INTEGER NOT NULL, pages INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0, completed_at INTEGER NOT NULL DEFAULT 0, last_full_pages INTEGER NOT NULL DEFAULT 0, last_full_dirs INTEGER NOT NULL DEFAULT 0, lease TEXT NOT NULL DEFAULT '', lease_until INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '', stats_dirty TEXT NOT NULL DEFAULT '*');
    CREATE TABLE private_gallery_queue(scope TEXT, epoch INTEGER, fid TEXT, done INTEGER);
    CREATE TABLE private_gallery_items(scope TEXT NOT NULL, epoch INTEGER NOT NULL, fid TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, tag TEXT NOT NULL, PRIMARY KEY(scope, fid));
    CREATE INDEX private_gallery_stream ON private_gallery_items(scope, day DESC, fid);
    INSERT INTO private_gallery_state(scope, epoch) VALUES('${SCOPE}', 1);
    INSERT INTO private_gallery_queue VALUES('${SCOPE}', 1, 'open-folder', 0);`)
  const insert = sql.prepare("INSERT INTO private_gallery_items VALUES(?,?,?,?,?,?)")
  for (const month of months) for (let i = 0; i < perMonth; i++) insert.run(SCOPE, 1, month + "-" + i, month + "-" + String(1 + (i % 28)).padStart(2, "0"), i % 3 ? "image" : "video", i % 4 ? "" : "cat")
  return sql
}

const state = (sql: DatabaseSync) => one(sql, "SELECT * FROM private_gallery_state WHERE scope=?", SCOPE)
const visibleOf = (s: any) => Math.max(1, Number(s.epoch) - (s.done ? 0 : 1))
const signatureOf = (s: any) => [s.epoch, s.pages, s.done, s.revision].join(":")
const order = (rows: any[]) =>
  rows.map((r) => ({ month: String(r.month), kind: String(r.kind), n: Number(r.n), tagged: Number(r.tagged) })).sort((a, b) => (a.month < b.month ? 1 : a.month > b.month ? -1 : a.kind < b.kind ? -1 : 1))
const recount = (sql: DatabaseSync, visible: number) =>
  order(sql.prepare("SELECT substr(day,1,7) AS month, kind, COUNT(*) AS n, SUM(tag<>'') AS tagged FROM private_gallery_items WHERE scope=? AND epoch>=? GROUP BY month, kind").all(SCOPE, visible) as any[])
const stats = (sql: DatabaseSync) => one(sql, "SELECT * FROM private_gallery_stats WHERE scope=?", SCOPE)

/** The invariant. Returns whether the stats claimed to be current. */
function checkStats(sql: DatabaseSync, label: string) {
  const s = state(sql), a = stats(sql)
  if (!a.signature || a.signature !== signatureOf(s)) return false
  assert.deepEqual(order(JSON.parse(a.payload)), recount(sql, visibleOf(s)), label)
  return true
}

/**
 * A scan page as scanStep writes it: read the previous rows, then one batch that
 * upserts the rows and appends their dirty months through the real completion SQL.
 */
async function scanWrite(d1: any, lease: string, rows: [string, string, string, string][], restamp: string[] = []) {
  const s = await d1.prepare("SELECT * FROM private_gallery_state WHERE scope=?").bind(SCOPE).first()
  const ids = [...rows.map((r) => r[0]), ...restamp]
  const prev = new Map<string, any>()
  if (ids.length) for (const r of (await d1.prepare("SELECT * FROM private_gallery_items WHERE scope=? AND fid IN (" + ids.map(() => "?").join(",") + ")").bind(SCOPE, ...ids).all()).results) prev.set(r.fid, r)
  const visible = visibleOf(s), marks = new Set<string>()
  for (const [fid, day, kind, tag] of rows) for (const m of galleryStatsMonths(prev.get(fid), day, kind, tag, visible)) marks.add(m)
  for (const fid of restamp) if (prev.has(fid) && Number(prev.get(fid).epoch) < visible) marks.add(String(prev.get(fid).day).slice(0, 7))
  const dirty = marks.size ? "," + [...marks].join(",") : ""
  await d1.batch([
    d1.prepare("UPDATE private_gallery_state SET lease=? WHERE scope=?").bind(lease, SCOPE),
    ...rows.map(([fid, day, kind, tag]) =>
      d1.prepare("INSERT INTO private_gallery_items VALUES(?,?,?,?,?,?) ON CONFLICT(scope,fid) DO UPDATE SET epoch=excluded.epoch, day=excluded.day, kind=excluded.kind, tag=excluded.tag").bind(SCOPE, s.epoch, fid, day, kind, tag),
    ),
    ...(restamp.length ? [d1.prepare("UPDATE private_gallery_items SET epoch=? WHERE scope=? AND fid IN (" + restamp.map(() => "?").join(",") + ")").bind(s.epoch, SCOPE, ...restamp)] : []),
    d1.prepare(galleryCompleteFullSql).bind(Date.now(), dirty, dirty, SCOPE, lease),
  ])
}

const refresh = (d1: any) => refreshGalleryStats({ db: d1, scope: SCOPE })

function quiet<T>(fn: () => Promise<T>, logs: any[][] = []) {
  const real = console.log
  console.log = (...a: any[]) => void logs.push(a)
  return fn().finally(() => (console.log = real))
}

/** Runs a body against the shared database one D1 call at a time, when stepped. */
class Actor {
  done = false
  error: unknown
  private release: (() => void) | null = null
  private wake!: () => void
  private parked!: Promise<void>
  readonly started: Promise<void>
  constructor(sql: DatabaseSync, body: (d1: any) => Promise<void>) {
    this.arm()
    this.started = this.parked
    const d1 = fakeD1(sql, { gate: () => new Promise<void>((resolve) => ((this.release = resolve), this.wake())) })
    body(d1).then(
      () => ((this.done = true), this.wake()),
      (e) => ((this.error = e), (this.done = true), this.wake()),
    )
  }
  private arm() {
    this.parked = new Promise((resolve) => (this.wake = resolve))
  }
  async step() {
    const release = this.release!
    this.release = null
    this.arm()
    release()
    await this.parked
  }
}

test("every interleaving of two refreshes and a scan write keeps the stats exact", async () => {
  const MONTHS = Array.from({ length: 12 }, (_, i) => "2025-" + String(i + 1).padStart(2, "0"))
  // Stateless model checking: replay from scratch with a choice prefix, then
  // backtrack to the last decision that still has an untried alternative.
  let prefix: number[] = [], schedules = 0, published = 0
  for (;;) {
    const sql = database(MONTHS, 10)
    const setup = fakeD1(sql)
    const logs: any[][] = []
    await quiet(async () => {
      await refresh(setup) // full recount, clears the initial "*"
      await scanWrite(setup, "w0", [["new-0", "2025-03-09", "image", ""]]) // leaves ",2025-03" dirty
    }, logs)
    const actors = [
      new Actor(sql, (d1) => refresh(d1)),
      new Actor(sql, (d1) => refresh(d1)),
      // New photo, a move to another month, a retag, an invisible row coming back.
      new Actor(sql, (d1) => scanWrite(d1, "w1", [["new-1", "2025-07-01", "video", ""], ["2025-02-3", "2025-09-15", "image", ""], ["2025-05-4", "2025-05-05", "video", ""]])),
    ]
    await Promise.all(actors.map((a) => a.started))
    const choices: number[] = [], options: number[] = []
    await quiet(async () => {
      for (let i = 0; ; i++) {
        const live = actors.filter((a) => !a.done)
        if (!live.length) break
        const pick = i < prefix.length ? prefix[i] : 0
        choices.push(pick)
        options.push(live.length)
        await live[pick].step()
      }
    }, logs)
    for (const a of actors) assert.equal(a.error, undefined)
    const label = "schedule " + choices.join("")
    checkStats(sql, label)
    // Quiescent: one more refresh must leave the stats current and exact.
    await quiet(() => refresh(setup), logs)
    assert.ok(checkStats(sql, label + " +final"), label + ": stats current after a quiet refresh")
    assert.equal(state(sql).stats_dirty, "", label)
    published += logs.filter((l) => l[0] === "[GalleryStats] refreshed" && l[1].published).length
    schedules++
    let j = choices.length - 1
    while (j >= 0 && choices[j] + 1 >= options[j]) j--
    if (j < 0) break
    prefix = [...choices.slice(0, j), choices[j] + 1]
  }
  assert.ok(schedules > 100, `explored ${schedules} schedules`)
  assert.ok(published > schedules, "refreshes did publish")
})

test("random scan writes: incremental refreshes stay exact, fall back when they must, and read far less", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 8, 1) })
  // mulberry32: every residue occurs (an LCG's low bits have short periods).
  let seed = 7
  const rand = (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) % n
  }
  const seen = new Array(6).fill(0)
  const MONTHS = Array.from({ length: 36 }, (_, i) => String(2023 + Math.floor(i / 12)) + "-" + String((i % 12) + 1).padStart(2, "0"))
  const sql = database(MONTHS, 20)
  const scanned: number[][] = [] // [rows scanned by the refresh, rows a full recount scans]
  const d1 = fakeD1(sql, {
    onExec: (q, args) => {
      if (/^WITH m\(lo,hi\)/.test(q)) {
        let n = 0
        for (let i = 0; i + 1 < args.length - 2; i += 2) n += Number(one(sql, "SELECT COUNT(*) AS n FROM private_gallery_items WHERE scope=? AND day BETWEEN ? AND ?", SCOPE, args[i], args[i + 1]).n)
        scanned.push([n, Number(one(sql, "SELECT COUNT(*) AS n FROM private_gallery_items").n)])
      }
    },
  })
  const logs: any[][] = []
  const modes = () => logs.filter((l) => l[0] === "[GalleryStats] refreshed").map((l) => l[1].mode)
  await quiet(() => refresh(d1), logs)
  assert.deepEqual(modes(), ["full"])
  assert.ok(checkStats(sql, "initial"))
  let fid = 0, lease = 0
  const day = () => MONTHS[rand(MONTHS.length)] + "-" + String(1 + rand(28)).padStart(2, "0")
  for (let round = 0; round < 300; round++) {
    const rows: [string, string, string, string][] = []
    const restamp: string[] = []
    for (let k = rand(4); k >= 0; k--) {
      const existing = one(sql, "SELECT * FROM private_gallery_items ORDER BY fid LIMIT 1 OFFSET ?", rand(Number(one(sql, "SELECT COUNT(*) AS n FROM private_gallery_items").n)))
      const kind = rand(6)
      seen[kind]++
      switch (kind) {
        case 0: rows.push(["r" + fid++, day(), KINDS[rand(2)], TAGS[rand(2)]]); break
        case 1: rows.push([existing.fid, day(), existing.kind, existing.tag]); break // moved in time
        case 2: rows.push([existing.fid, existing.day, KINDS[rand(2)], existing.tag]); break
        case 3: rows.push([existing.fid, existing.day, existing.kind, TAGS[rand(2)]]); break
        case 4: rows.push([existing.fid, existing.day, existing.kind, existing.tag]); break // thumbnail refresh only
        case 5: restamp.push(existing.fid); break
      }
    }
    if (round % 50 === 25) {
      // The pass has seen two thirds of the rows (re-stamping visible rows changes
      // no total) and its last page commits now: the visible epoch moves to this
      // pass and the rows it did not see hide.
      sql.exec("UPDATE private_gallery_items SET epoch=(SELECT epoch FROM private_gallery_state) WHERE rowid % 3 <> 0 AND epoch>=" + visibleOf(state(sql)))
      sql.exec("UPDATE private_gallery_queue SET done=1")
    }
    if (round % 50 === 26) {
      // The next pass starts (beginFull): a new epoch, the visible epoch unchanged.
      sql.exec("UPDATE private_gallery_state SET epoch=epoch+1, done=0, pages=0")
      sql.exec("INSERT INTO private_gallery_queue SELECT scope, epoch, 'open-folder', 0 FROM private_gallery_state")
    }
    await scanWrite(d1, "l" + lease++, rows, restamp)
    t.mock.timers.tick(30 * 60000) // one regular stats slot per scan page
    await quiet(() => refresh(d1), logs)
    checkStats(sql, "round " + round)
  }
  // Catch up: past the throttle, a refresh makes the stats current again.
  t.mock.timers.tick(3 * 3600000)
  await quiet(() => refresh(d1), logs)
  assert.ok(checkStats(sql, "final"), "current after the throttle")
  const m = modes()
  assert.ok(seen.every((n) => n > 50), `every kind of change occurs: ${seen}`)
  const count = (mode: string) => m.filter((x) => x === mode).length
  assert.ok(count("months") > 250, `incremental refreshes: ${count("months")}`)
  // The first completion keeps the visible epoch (1); the five after it move it.
  assert.equal(count("full"), 1 + 5, "each moved visible epoch forces one full recount")
  const ratio = scanned.reduce((a, [n]) => a + n, 0) / scanned.reduce((a, [, all]) => a + all, 0)
  console.log("# incremental refreshes scanned " + (ratio * 100).toFixed(1) + "% of the rows full recounts would")
  assert.ok(ratio < 0.25)
})

test("an overflowing dirty list collapses to '*' and forces one full recount once the throttle allows", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 8, 1) })
  const sql = database(["2025-01", "2025-02", "2025-03", "2025-04"], 10)
  const d1 = fakeD1(sql)
  const logs: any[][] = []
  await quiet(() => refresh(d1), logs)
  // Overflow: more dirty text than the cap collapses to "*", never truncates.
  for (let i = 0; i < 140; i++) await scanWrite(d1, "o" + i, [["o" + i, "2025-0" + (1 + (i % 4)) + "-02", "image", ""]])
  assert.equal(state(sql).stats_dirty.startsWith("*"), true)
  assert.ok(state(sql).stats_dirty.length <= 1024)
  const before = logs.length
  await quiet(() => refresh(d1), logs)
  assert.equal(logs.length, before, "a full recount inside the throttle waits")
  assert.equal(checkStats(sql, "throttled"), false, "and the stats do not claim to be current")
  t.mock.timers.tick(2 * 3600000)
  await quiet(() => refresh(d1), logs)
  assert.equal(logs.at(-1)?.[1].mode, "full")
  assert.ok(checkStats(sql, "after overflow"))
  assert.equal(state(sql).stats_dirty, "")
})

test("through the real cron: scans mark what they change, stats stay exact, a new pass hides deletions", async (t) => {
  const MONTHS = Array.from({ length: 24 }, (_, i) => String(2024 + Math.floor(i / 12)) + "-" + String((i % 12) + 1).padStart(2, "0"))
  const file = (fid: string, name: string, updated: number, extra: any = {}) => ({ fid, filename: name, isdir: 0, size: 1000, created_at: START - DAY, updated_at: updated, ...extra })
  const photo = (month: string, i: number) => "IMG_" + month.replace("-", "") + String(1 + (i % 28)).padStart(2, "0") + "_" + i + ".jpg"
  const CHANGES = START + 26 * 3600000, DELETES = START + 29 * 3600000, ADDS = START + 6 * 3600000, RESTORE = START + 3 * DAY
  const upstream: Upstream = (fid, now) => {
    if (fid === "0") {
      const dirs = MONTHS.map((m) => ({ fid: "M" + m, filename: m, isdir: 1, updated_at: START - DAY }))
      return now >= ADDS ? [...dirs, { fid: "M2026-01", filename: "2026-01", isdir: 1, updated_at: ADDS }] : dirs
    }
    if (fid === "M2026-01") return Array.from({ length: 3 }, (_, i) => file("n" + i, photo("2026-01", i), ADDS))
    const month = fid.slice(1)
    if (!MONTHS.includes(month)) return null
    let files = Array.from({ length: 20 }, (_, i) => file(month + "-" + i, photo(month, i), START - DAY))
    if (month === "2025-12" && now >= ADDS) files.push(...Array.from({ length: 5 }, (_, i) => file("add" + i, photo(month, 40 + i), ADDS)))
    // Four photos deleted; one comes back unchanged once the new pass has hidden it.
    if (month === "2025-12" && now >= DELETES) files = files.filter((_, i) => i % 6 !== 1 || (i === 7 && now >= RESTORE))
    if (month === "2025-11" && now >= CHANGES) {
      files = files.map((f, i) =>
        i < 3 ? { ...f, updated_at: CHANGES, tags: ["cat"] } // retagged
        : i < 5 ? { ...f, updated_at: CHANGES, filename: photo("2025-10", 30 + i) } // re-dated into another month
        : i === 5 ? { ...f, updated_at: CHANGES, filename: f.filename.replace(".jpg", ".mp4") } // now a video
        : f)
    }
    return files
  }
  const pending: any[][] = [], scanned: number[][] = [], logs: any[][] = []
  let current = 0
  const { sql } = await simulate(
    t,
    upstream,
    4,
    (tick, db) => {
      if (tick === START + 2 * DAY + 3600000) db.exec("UPDATE private_gallery_state SET completed_at=completed_at-" + 7 * DAY) // the weekly pass is due
      for (const args of pending.splice(0)) {
        let n = 0
        for (let i = 0; i + 1 < args.length - 2; i += 2) n += Number(one(db, "SELECT COUNT(*) AS n FROM private_gallery_items WHERE day BETWEEN ? AND ?", args[i], args[i + 1]).n)
        scanned.push([n, Number(one(db, "SELECT COUNT(*) AS n FROM private_gallery_items").n)])
      }
      const s = one(db, "SELECT * FROM private_gallery_state"), a = one(db, "SELECT * FROM private_gallery_stats")
      if (a.signature && a.signature === signatureOf(s)) {
        current++
        const visible = visibleOf(s)
        const expected = order(db.prepare("SELECT substr(day,1,7) AS month, kind, COUNT(*) AS n, SUM(tag<>'') AS tagged FROM private_gallery_items WHERE epoch>=? GROUP BY month, kind").all(visible) as any[])
        assert.deepEqual(order(JSON.parse(a.payload)), expected, "stats at " + new Date(tick).toISOString())
        assert.equal(s.stats_dirty, "", "current stats leave nothing dirty")
      }
    },
    { onLog: (args) => logs.push(args), onExec: (q, args) => void (/^WITH m\(lo,hi\)/.test(q) && pending.push(args)) },
  )
  const refreshes = logs.filter((l) => l[0] === "[GalleryStats] refreshed").map((l) => l[1])
  const modes = refreshes.map((r) => r.mode)
  const s = one(sql, "SELECT * FROM private_gallery_state")
  assert.equal(Number(s.epoch), 2, "a second full pass ran")
  assert.equal(Number(s.done), 1, "and completed")
  assert.ok(current > 100, `stats were current (and checked) on ${current} ticks`)
  assert.ok(modes.filter((m) => m === "months").length >= 10, `incremental refreshes: ${modes.join(",")}`)
  assert.ok(modes.filter((m) => m === "full").length <= 3, `full recounts: ${modes.join(",")}`)
  // The changes did reach the stats: re-dated, retagged and converted photos, additions, deletions.
  const final = JSON.parse(one(sql, "SELECT payload FROM private_gallery_stats").payload)
  const at = (month: string, kind: string) => final.find((m: any) => m.month === month && m.kind === kind) || { n: 0, tagged: 0 }
  assert.deepEqual([at("2025-11", "image").n, at("2025-11", "image").tagged, at("2025-11", "video").n], [17, 3, 1])
  assert.equal(at("2025-10", "image").n, 22)
  assert.equal(at("2025-12", "image").n, 22, "20 + 5 added - 4 deleted (hidden once the new pass completed) + 1 back")
  assert.equal(Number(one(sql, "SELECT epoch FROM private_gallery_items WHERE fid='2025-12-7'").epoch), 2, "the returning photo was re-stamped by a scan")
  assert.equal(at("2026-01", "image").n, 3)
  const ratio = scanned.reduce((a, [n]) => a + n, 0) / scanned.reduce((a, [, all]) => a + all, 0)
  console.log("# cron: " + modes.length + " refreshes (" + modes.filter((m) => m === "months").length + " incremental), which scanned " + (ratio * 100).toFixed(1) + "% of the rows full recounts would")
  assert.ok(ratio < 0.3)
})

