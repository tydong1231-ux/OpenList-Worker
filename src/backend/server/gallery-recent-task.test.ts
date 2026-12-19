import assert from "node:assert/strict"
import { test } from "node:test"
import { DatabaseSync } from "node:sqlite"
import { gallerySchema, galleryRecentTaskArgs, galleryRecentTaskSql, galleryHotTaskSql, galleryHotTaskArgs, galleryRotationTaskSql, galleryRotationTaskArgs } from "./gallery-memory"
import { START, one, photos, simulate, type Upstream } from "./gallery-sim.testkit"

/**
 * Audit P-3: choosing the next incremental folder read the whole queue (2,202
 * rows in production, 3,070 rows per call with the hot-folder lookup) on every
 * recent tick, because almost every folder is due. The new query asks each
 * priority class with one bounded index probe.
 *
 * Property: for any queue, items and clock, it picks exactly the row the old
 * full-queue query picked. The old query is kept here verbatim as the oracle.
 */

const OLD =
  "WITH hot AS (SELECT DISTINCT folder FROM (SELECT folder FROM private_gallery_items INDEXED BY private_gallery_stream WHERE scope=? AND +epoch>=? ORDER BY day DESC,fid ASC LIMIT 64)), candidates AS (SELECT q.*,CASE WHEN q.path IN (SELECT folder FROM hot) THEN 0 WHEN q.fid='0' THEN 1 WHEN q.recent_due<0 THEN 2 ELSE 3 END AS priority FROM private_gallery_queue q WHERE q.scope=? AND q.epoch=?) SELECT * FROM candidates WHERE recent_due<=? OR (?=1 AND priority<=1 AND recent_page=0 AND checked_at>0 AND checked_at<=? AND recent_due>?) ORDER BY CASE WHEN recent_page>0 THEN 0 ELSE 1 END,priority,checked_at,depth,fid LIMIT 1"
const oldArgs = (scope: string, visible: number, epoch: number, now: number, manual: boolean) => [scope, visible, scope, epoch, now, manual ? 1 : 0, now - 300000, now + 1800000]

function database() {
  const db = new DatabaseSync(":memory:")
  for (const sql of gallerySchema) db.exec(sql)
  return db
}

test("the bounded selection picks exactly what the full-queue query picked", () => {
  const db = database()
  const addQ = db.prepare("INSERT INTO private_gallery_queue(scope,epoch,fid,path,depth,page,done,next_check,recent_page,checked_at,recent_due,failures) VALUES(?,?,?,?,?,?,?,?,?,?,?,0)")
  const addI = db.prepare("INSERT INTO private_gallery_items(scope,epoch,fid,full_path,folder,name,kind,day,date_source,size,tag,thumb_enc,shuffle) VALUES(?,?,?,?,?,?,'image',?,'name',1,'','',0)")
  const oldSql = db.prepare(OLD), newSql = db.prepare(galleryRecentTaskSql)
  let seed = 11
  const rand = (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) % n
  }
  const pick = <T,>(list: T[]) => list[rand(list.length)]
  const PATHS = ["/r", "/r/a", "/r/b", "/r/c", "/r/a/d", "/r/e", "/r/f", "/r/a/g"]
  const DAYS = ["2026-11-01", "2026-11-02", "2026-12-24", "2025-01-09", "0000-00-00"]
  const now = 10 * 86400000
  const MIN = 60000, HOUR = 3600000
  const DUE = [-1, 0, now - 1000, now, now + 1000, now + 29 * MIN, now + 30 * MIN, now + 31 * MIN, now + 3 * HOUR, now + 3 * 86400000]
  const CHECKED = [0, 0, 1, now - MIN, now - 5 * MIN, now - 5 * MIN - 1, now - 6 * MIN, now - 3 * HOUR, now - 2 * 86400000]
  const outcome = new Map<string, number>()
  for (let trial = 0; trial < 6000; trial++) {
    db.exec("DELETE FROM private_gallery_queue; DELETE FROM private_gallery_items")
    const epoch = 1 + rand(3), visible = Math.max(1, epoch - rand(2)), manual = rand(2) === 1
    for (const scope of ["s", "x"]) {
      for (let i = 0, n = rand(scope === "s" ? 30 : 6); i < n; i++) {
        addQ.run(scope, rand(5) ? epoch : epoch - 1, i === 0 && rand(2) ? "0" : "f" + i, pick(PATHS), rand(4), rand(3), rand(3), 0, rand(10) ? 0 : 1 + rand(3), pick(CHECKED), pick(DUE))
      }
      for (let i = 0, n = rand(90); i < n; i++) addI.run(scope, Math.max(0, visible - 1 + rand(3)), "i" + i, "/x", pick(PATHS), "n" + i, pick(DAYS))
    }
    const expected = oldSql.get(...oldArgs("s", visible, epoch, now, manual)) as any
    const actual = newSql.get(...galleryRecentTaskArgs("s", visible, epoch, now, manual)) as any
    assert.deepEqual(actual && { ...actual }, expected && { ...expected }, `trial ${trial}`)
    const key = expected ? (expected.recent_page > 0 ? "open/" : "") + "priority " + expected.priority : "none"
    outcome.set(key, (outcome.get(key) || 0) + 1)
  }
  // Every branch of the selection was exercised.
  for (const key of ["none", "open/priority 0", "priority 0", "priority 1", "priority 2", "priority 3"]) assert.ok((outcome.get(key) || 0) > 20, `${key}: ${JSON.stringify([...outcome])}`)
})

// The cron's two halves of the same selection. Oracle: the full-queue query
// restricted to hot folders and the root, or to every other folder.
const CANDIDATES = OLD.slice(0, OLD.indexOf(" SELECT * FROM candidates"))
const ORDER = " ORDER BY CASE WHEN recent_page>0 THEN 0 ELSE 1 END,priority,checked_at,depth,fid LIMIT 1"
const HOT_ORACLE = CANDIDATES + " SELECT * FROM candidates WHERE priority<=1 AND recent_due<=?" + ORDER
const ROTATION_ORACLE = CANDIDATES + " SELECT * FROM candidates WHERE priority>=2 AND recent_due<=?" + ORDER

test("the hot and rotation selections split the queue exactly and each picks what the full-queue query would", () => {
  const db = database()
  const addQ = db.prepare("INSERT INTO private_gallery_queue(scope,epoch,fid,path,depth,page,done,next_check,recent_page,checked_at,recent_due,failures) VALUES(?,?,?,?,?,?,?,?,?,?,?,0)")
  const addI = db.prepare("INSERT INTO private_gallery_items(scope,epoch,fid,full_path,folder,name,kind,day,date_source,size,tag,thumb_enc,shuffle) VALUES(?,?,?,?,?,?,'image',?,'name',1,'','',0)")
  const hot = [db.prepare(HOT_ORACLE), db.prepare(galleryHotTaskSql)], rotation = [db.prepare(ROTATION_ORACLE), db.prepare(galleryRotationTaskSql)], all = db.prepare(OLD)
  let seed = 29
  const rand = (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) % n
  }
  const pick = <T,>(list: T[]) => list[rand(list.length)]
  const PATHS = ["/r", "/r/a", "/r/b", "/r/c", "/r/a/d", "/r/e", "/r/f", "/r/a/g"]
  const DAYS = ["2026-11-01", "2026-11-02", "2026-12-24", "2025-01-09", "0000-00-00"]
  const now = 10 * 86400000, MIN = 60000, HOUR = 3600000
  const DUE = [-1, 0, now - 1000, now, now + 1000, now + 4 * MIN, now + 29 * MIN, now + 3 * HOUR, now + 3 * 86400000]
  const CHECKED = [0, 0, 1, now - MIN, now - 5 * MIN, now - 3 * HOUR, now - 2 * 86400000]
  const seen = new Map<string, number>()
  for (let trial = 0; trial < 6000; trial++) {
    db.exec("DELETE FROM private_gallery_queue; DELETE FROM private_gallery_items")
    const epoch = 1 + rand(3), visible = Math.max(1, epoch - rand(2))
    for (const scope of ["s", "x"]) {
      for (let i = 0, n = rand(scope === "s" ? 30 : 6); i < n; i++) {
        addQ.run(scope, rand(5) ? epoch : epoch - 1, i === 0 && rand(2) ? "0" : "f" + i, pick(PATHS), rand(4), rand(3), rand(3), 0, rand(8) ? 0 : 1 + rand(3), pick(CHECKED), pick(DUE))
      }
      for (let i = 0, n = rand(90); i < n; i++) addI.run(scope, Math.max(0, visible - 1 + rand(3)), "i" + i, "/x", pick(PATHS), "n" + i, pick(DAYS))
    }
    const oracleArgs = ["s", visible, "s", epoch, now]
    const [hotWant, hotGot] = [hot[0].get(...oracleArgs) as any, hot[1].get(...galleryHotTaskArgs("s", visible, epoch, now)) as any]
    const [rotWant, rotGot] = [rotation[0].get(...oracleArgs) as any, rotation[1].get(...galleryRotationTaskArgs("s", visible, epoch, now)) as any]
    assert.deepEqual(hotGot && { ...hotGot }, hotWant && { ...hotWant }, `hot, trial ${trial}`)
    assert.deepEqual(rotGot && { ...rotGot }, rotWant && { ...rotWant }, `rotation, trial ${trial}`)
    // Together they cover the whole recent lane: its pick is one of the two.
    const whole = all.get(...oldArgs("s", visible, epoch, now, false)) as any
    assert.deepEqual(whole && { ...whole }, (hotWant ?? rotWant) && { ...(hotWant && (!rotWant || Number(hotWant.recent_page) > 0 || Number(rotWant.recent_page) === 0) ? hotWant : rotWant) }, `split, trial ${trial}`)
    const key = (hotWant ? "hot " + (hotWant.recent_page > 0 ? "open " : "") + hotWant.priority : "hot none") + " / " + (rotWant ? "rotation " + (rotWant.recent_page > 0 ? "open " : "") + rotWant.priority : "rotation none")
    seen.set(key, (seen.get(key) || 0) + 1)
  }
  for (const k of ["hot none", "hot 0", "hot open 0", "hot 1", "rotation none", "rotation 2", "rotation 3", "rotation open"]) {
    assert.ok([...seen.keys()].some((key) => key.includes(k)), `${k} never exercised: ${JSON.stringify([...seen])}`)
  }
})

test("every queue access is a bounded index search, never a scan of the queue", () => {
  const db = database()
  const addQ = db.prepare("INSERT INTO private_gallery_queue(scope,epoch,fid,path,depth,recent_page,checked_at,recent_due) VALUES('s',1,?,?,?,0,?,0)")
  db.exec("BEGIN")
  for (let i = 0; i < 3000; i++) addQ.run(i ? "f" + i : "0", "/r/" + i, 1 + (i % 5), i < 1800 ? 0 : i)
  for (let i = 0; i < 64; i++) db.prepare("INSERT INTO private_gallery_items(scope,epoch,fid,full_path,folder,name,kind,day,date_source,size,tag,thumb_enc,shuffle) VALUES('s',1,?,'/x',?,'n','image','2026-11-01','name',1,'','',0)").run("i" + i, "/r/" + (i % 3))
  db.exec("COMMIT; ANALYZE")
  const args = galleryRecentTaskArgs("s", 1, 1, 10 ** 12, false)
  const plan = (db.prepare("EXPLAIN QUERY PLAN " + galleryRecentTaskSql).all(...args) as any[]).map((r) => String(r.detail))
  const queue = plan.filter((d) => / q\b| q USING/.test(d))
  assert.ok(queue.length >= 5, plan.join("\n"))
  for (const d of queue) assert.match(d, /^SEARCH q USING INDEX (private_gallery_queue_(open|path|new|checked)|sqlite_autoindex_private_gallery_queue_1) \(scope=\? AND /, plan.join("\n"))
  // The last-checked walk needs no sort of its own: it stops at the first due row.
  assert.ok(!plan.some((d) => /SCAN q\b/.test(d)), plan.join("\n"))
  assert.deepEqual({ ...(db.prepare(galleryRecentTaskSql).get(...args) as any) }, { ...(db.prepare(OLD).get(...oldArgs("s", 1, 1, 10 ** 12, false)) as any) })
  for (const [sql, a] of [[galleryHotTaskSql, galleryHotTaskArgs("s", 1, 1, 10 ** 12)], [galleryRotationTaskSql, galleryRotationTaskArgs("s", 1, 1, 10 ** 12)]] as const) {
    const p = (db.prepare("EXPLAIN QUERY PLAN " + sql).all(...a) as any[]).map((r) => String(r.detail))
    for (const d of p.filter((d) => / q\b| q USING/.test(d))) assert.match(d, /^SEARCH q USING INDEX (private_gallery_queue_(open|path|new|checked)|sqlite_autoindex_private_gallery_queue_1) \(scope=\? AND /, p.join("\n"))
    assert.ok(!p.some((d) => /SCAN q\b/.test(d)), p.join("\n"))
  }
})

test("an installation from before the upgrade gains the indexes, loses the redundant one, and gets the dirty-month column on its next tick", async (t) => {
  const NEW_INDEXES = ["private_gallery_queue_path", "private_gallery_queue_checked", "private_gallery_queue_open", "private_gallery_queue_new"]
  const DOWNGRADE = START + 3 * 3600000, ADDED = START + 5 * 3600000
  const upstream: Upstream = (fid, now) => {
    if (fid === "0") return ["a", "b", "c"].map((n) => ({ fid: "D" + n, filename: n, isdir: 1 }))
    // After the upgrade one more photo arrives, so the stats must change.
    if (/^D[abc]$/.test(fid)) return photos(fid + "p", fid === "Da" && now >= ADDED ? 5 : 4)
    return null
  }
  let downgraded = false, migrated: any = null, listingsAfter = 0
  const indexes = (db: DatabaseSync) => (db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'private_gallery_queue_%'").all() as any[]).map((r) => r.name)
  const { sql, listings } = await simulate(t, upstream, 1, (tick, db) => {
    if (tick === DOWNGRADE) {
      // What production looks like before this change is deployed.
      for (const name of NEW_INDEXES) db.exec("DROP INDEX " + name)
      db.exec("CREATE INDEX private_gallery_date ON private_gallery_items(scope,epoch,day DESC,fid)")
      db.exec("ALTER TABLE private_gallery_state DROP COLUMN stats_dirty")
      downgraded = true
    } else if (downgraded && !migrated && (db.prepare("PRAGMA table_info(private_gallery_state)").all() as any[]).some((c) => c.name === "stats_dirty")) {
      migrated = { at: tick, indexes: indexes(db), dirty: one(db, "SELECT stats_dirty FROM private_gallery_state").stats_dirty, date: one(db, "SELECT name FROM sqlite_master WHERE name='private_gallery_date'").name }
    }
  })
  listingsAfter = listings.filter((l) => l.at > DOWNGRADE).length
  assert.ok(migrated, "migrated again after the downgrade")
  assert.ok(migrated.at <= DOWNGRADE + 15 * 60000, "by the next scan (the next recent slot at the latest)")
  for (const name of NEW_INDEXES) assert.ok(migrated.indexes.includes(name), `${name} recreated: ${migrated.indexes}`)
  assert.equal(migrated.date, undefined, "the redundant date index is dropped")
  // Unknown until a full recount; while nothing changes the old payload stays exact.
  assert.equal(migrated.dirty, "*")
  assert.ok(listingsAfter > 3, `the recent lane kept listing folders: ${listingsAfter}`)
  const s = one(sql, "SELECT * FROM private_gallery_state"), a = one(sql, "SELECT * FROM private_gallery_stats")
  assert.equal(a.signature, [s.epoch, s.pages, s.done, s.revision].join(":"), "stats current again by the end of the day")
  assert.equal(s.stats_dirty, "")
  assert.deepEqual(JSON.parse(a.payload).map((m: any) => m.n), [13], "the photo added after the upgrade is counted")
})
