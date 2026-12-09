import assert from "node:assert/strict"
import { test } from "node:test"
import { DatabaseSync } from "node:sqlite"
import { Hono } from "hono"
import { sign } from "hono/jwt"
import { compileGalleryExcludes, parseGalleryExcludes } from "./gallery-exclude"
import { galleryDropFolderSql, galleryMemoryRouter, gallerySchema, gallerySettingsSchema, gallerySweepDeleteSql, gallerySweepScanSql, sweepGalleryExcludes } from "./gallery-memory"
import { DAY, ROOT, START, fakeD1, one, photos, simulate, type Upstream } from "./gallery-sim.testkit"

/**
 * 「排除目录」: folders the owner never wants in the album. Properties:
 * - a rule covers exactly the folders it names and everything below them
 *   (checked against a segment-by-segment reference matcher);
 * - the sweep removes exactly the covered rows of the current scope, every
 *   covered row, a bounded page at a time, and asks for one full stats
 *   recount once media were removed;
 * - every sweep statement reaches rows by rowid, never through an index on
 *   scope (D1 keeps no ANALYZE statistics; with an index the statement read
 *   the whole table, which spent the account's daily read allowance), and the
 *   sweep stops for the day at its read limit;
 * - once a rule is saved the scanner never lists a covered folder again, a
 *   pass whose open folders were all covered still completes, and taking a
 *   rule away brings its folders back with the next complete pass.
 */

function mulberry32(seed: number) {
  return () => {
    seed |= 0
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// Reference: a rule matches a path when its segments match a prefix of the
// path's segments, "*" within one segment, "**" any number of whole segments.
function segMatch(pattern: string, name: string): boolean {
  if (!pattern.includes("*")) return pattern === name
  const [head, ...rest] = pattern.split("*")
  if (!name.startsWith(head)) return false
  let pos = head.length
  for (let i = 0; i < rest.length; i++) {
    const part = rest[i]
    if (i === rest.length - 1) return name.length - pos >= part.length && name.endsWith(part)
    const at = name.indexOf(part, pos)
    if (at < 0) return false
    pos = at + part.length
  }
  return true
}
function prefixMatch(rule: string[], path: string[]): boolean {
  if (!rule.length) return true
  if (rule[0] === "**") {
    for (let k = 0; k <= path.length; k++) if (prefixMatch(rule.slice(1), path.slice(k))) return true
    return false
  }
  return path.length > 0 && segMatch(rule[0], path[0]) && prefixMatch(rule.slice(1), path.slice(1))
}
const reference = (rules: string[], path: string) => {
  if (path !== ROOT && !path.startsWith(ROOT + "/")) return false
  const segs = path.slice(ROOT.length).split("/").filter(Boolean)
  return rules.some((r) => prefixMatch(r.split("/"), segs))
}

test("a rule covers exactly the folders it names and everything below them", () => {
  const names = ["a", "ab", "b", "out-01", "out-x", "相册", "a.b", "a+b", "(1)"]
  const parts = ["a", "b", "out-", "相", "*", "a.", "+", "(1)"]
  for (let seed = 1; seed <= 300; seed++) {
    const rand = mulberry32(seed)
    const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)]
    const rules = Array.from({ length: 1 + Math.floor(rand() * 3) }, () =>
      Array.from({ length: 1 + Math.floor(rand() * 3) }, () => {
        if (rand() < 0.15) return "**"
        return Array.from({ length: 1 + Math.floor(rand() * 2) }, () => pick(parts)).join("")
      }).join("/"),
    ).filter((r) => !r.split("/").every((x) => x === "**"))
    const match = compileGalleryExcludes(rules)
    for (let i = 0; i < 40; i++) {
      const path = ROOT + Array.from({ length: Math.floor(rand() * 5) }, () => "/" + pick(names)).join("")
      assert.equal(match(path), reference(rules, path), `seed ${seed}: ${JSON.stringify(rules)} on ${path}`)
    }
    assert.equal(match("/elsewhere/a"), false)
  }
})

test("rules are normalized and unsafe rules are refused with their line", () => {
  const p = parseGalleryExcludes("# 注释\n\n/夸克网盘/Shared/\nShared\n夸克网盘\\Uploads\n  Backups/*/out-*  \r\n**/cache")
  assert.deepEqual(p.errors, [])
  assert.deepEqual(p.rules, ["Shared", "Uploads", "Backups/*/out-*", "**/cache"])
  const m = compileGalleryExcludes(p.rules)
  assert.ok(m(ROOT + "/Shared") && m(ROOT + "/Shared/x/y.jpg"))
  assert.ok(!m(ROOT + "/Shared-2") && !m(ROOT + "/SharedX/y.jpg") && !m(ROOT))
  assert.ok(m(ROOT + "/Backups/p1/out-0001/f.png") && !m(ROOT + "/Backups/out-0001"))
  assert.ok(m(ROOT + "/cache") && m(ROOT + "/a/b/cache/x") && !m(ROOT + "/a/cached"))
  for (const bad of ["/", "/夸克网盘", "**", "**/**", "a/**b", "a/../b", "x".repeat(400)]) {
    const r = parseGalleryExcludes("ok\n" + bad)
    assert.equal(r.errors.length, 1, bad)
    assert.match(r.errors[0], /^第 2 行/)
  }
  assert.equal(parseGalleryExcludes(Array.from({ length: 201 }, (_, i) => "d" + i).join("\n")).errors.length, 1)
})

test("the sweep removes exactly the covered rows of the current scope, a bounded page at a time", async () => {
  for (let seed = 1; seed <= 60; seed++) {
    const rand = mulberry32(seed)
    const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)]
    const sql = new DatabaseSync(":memory:")
    for (const s of gallerySchema) sql.exec(s)
    sql.exec(gallerySettingsSchema)
    sql.exec("CREATE TABLE private_gallery_thumbnail_plan (scope TEXT NOT NULL,folder TEXT NOT NULL,updated_at INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(scope,folder))")
    const epoch = 1 + Math.floor(rand() * 3), done = rand() < 0.5 ? 1 : 0
    sql.prepare("INSERT INTO private_gallery_state(scope,epoch,done,stats_dirty) VALUES('cur',?,?,'')").run(epoch, done)
    const dirs = ["/Family", "/Family/2024", "/Shared", "/Shared/x", "/Backups/p/out-01", "/Backups/p/keep", "/Uploads"]
    const addI = sql.prepare("INSERT INTO private_gallery_items(scope,epoch,fid,full_path,folder,name,kind,day,date_source,size,tag,thumb_enc,shuffle) VALUES(?,?,?,?,?,?,'image',?,'name',1,'','',0)")
    const addQ = sql.prepare("INSERT INTO private_gallery_queue(scope,epoch,fid,path,depth) VALUES(?,?,?,?,1)")
    const n = Math.floor(rand() * 300)
    for (let i = 0; i < n; i++) {
      const scope = rand() < 0.8 ? "cur" : "other", folder = ROOT + pick(dirs)
      addI.run(scope, 1 + Math.floor(rand() * epoch), "f" + i, folder + "/n" + i + ".jpg", folder, "n" + i + ".jpg", "202" + (i % 4) + "-0" + (1 + (i % 9)) + "-01")
      if (rand() < 0.3) addQ.run(scope, 1 + Math.floor(rand() * epoch), "d" + i, folder)
    }
    for (const d of dirs) if (rand() < 0.5) sql.prepare("INSERT INTO private_gallery_thumbnail_plan VALUES('cur',?,0,'[]')").run(ROOT + d)
    const rules = parseGalleryExcludes("Shared\nBackups/*/out-*\n" + (rand() < 0.5 ? "Uploads" : "")).rules
    const ignored = compileGalleryExcludes(rules)
    const before = (q: string) => sql.prepare(q).all() as any[]
    const items0 = before("SELECT scope,fid,full_path,day,epoch FROM private_gallery_items")
    const queue0 = before("SELECT scope,epoch,fid,path FROM private_gallery_queue")
    const plans0 = before("SELECT folder FROM private_gallery_thumbnail_plan")
    const visible = Math.max(1, epoch - (done ? 0 : 1))
    const g = { db: fakeD1(sql), scope: "cur", ignored, excludes: { text: "", rules, errors: [] } }
    const scan = 1 + Math.floor(rand() * 40)
    let runs = 0
    for (;;) {
      const r = await sweepGalleryExcludes(g, START, scan)
      if (!r) break
      assert.ok(r.phase === "plans" || r.removed <= scan, "one bounded page per run")
      assert.ok(++runs < 1000)
    }
    const key = (x: any) => JSON.stringify(x)
    const keep = (x: any, path: string) => x.scope !== "cur" || !ignored(path)
    assert.deepEqual(before("SELECT scope,fid,full_path,day,epoch FROM private_gallery_items").map(key).sort(), items0.filter((x) => keep(x, x.full_path)).map(key).sort(), `seed ${seed} items`)
    assert.deepEqual(before("SELECT scope,epoch,fid,path FROM private_gallery_queue").map(key).sort(), queue0.filter((x) => keep(x, x.path)).map(key).sort(), `seed ${seed} queue`)
    assert.deepEqual(before("SELECT folder FROM private_gallery_thumbnail_plan").map((x) => x.folder).sort(), plans0.map((x) => x.folder).filter((f) => !ignored(f)).sort())
    const marker = JSON.parse(one(sql, "SELECT value FROM private_gallery_settings WHERE key='exclude_sweep'").value)
    const gone = items0.filter((x) => !keep(x, x.full_path)).length + queue0.filter((x) => !keep(x, x.path)).length
    assert.equal(marker.phase, "done")
    assert.equal(marker.removed, gone)
    const media = items0.filter((x) => !keep(x, x.full_path)).length
    assert.equal(one(sql, "SELECT stats_dirty FROM private_gallery_state").stats_dirty, media ? "*" : "", `seed ${seed}: one full recount iff media were removed`)
    void visible
    const units = Number(one(sql, "SELECT write_units FROM private_gallery_budget").write_units || 0)
    assert.ok(units >= gone, "every removal is charged to the write budget")
    assert.equal(await sweepGalleryExcludes(g, START, scan), null, "a finished sweep does nothing")
  }
})

test("over real cron ticks: covered folders are never listed again, the pass completes, removed rules come back", async (t) => {
  const tree: Record<string, any[]> = {
    "0": [
      { fid: "Ffamily", filename: "Family", isdir: 1 },
      { fid: "Fbackups", filename: "Backups", isdir: 1 },
      { fid: "Fshared", filename: "Shared", isdir: 1 },
    ],
    Ffamily: photos("fam", 6),
    Fbackups: [{ fid: "Fproj", filename: "video-project", isdir: 1 }],
    Fproj: Array.from({ length: 30 }, (_, i) => ({ fid: "Fout" + i, filename: "out-" + String(i).padStart(5, "0"), isdir: 1 })),
    Fshared: photos("sh", 4),
  }
  for (let i = 0; i < 30; i++) tree["Fout" + i] = photos("o" + i + "-", 3)
  const covered = new Set(["Fshared", "Fproj", ...Array.from({ length: 30 }, (_, i) => "Fout" + i)])
  const upstream: Upstream = (fid) => tree[fid] || null
  const app = new Hono()
  app.route("/api/admin/gallery-memory", galleryMemoryRouter)
  const call = async (env: any, method: string, body?: any, path = "/excludes") => {
    const token = await sign({ id: 1, username: "admin", role: 2, exp: Math.floor(Date.now() / 1000) + 600, jti: "exclude-" + Date.now() }, env.JWT_SECRET)
    const res = await app.request("/api/admin/gallery-memory" + path, { method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }, env)
    return { status: res.status, json: (await res.json()) as any }
  }
  let savedAt = 0, removedAt = 0, midPass: any = null, refused: any = null, saved: any = null, restored: any = null
  const steps: number[] = []
  let queuedAfterSteps = -1
  const shownBefore: string[] = [], shownAfter: string[] = [], errors = new Set<string>()
  const timeline = async (env: any) => ((await call(env, "GET", undefined, "/timeline?sort=new")).json.data.items as any[]).map((f) => f.full_path)
  const atSave = START + 2 * 3600000, atRemove = START + 2 * DAY + 3600000
  const { sql, listings } = await simulate(t, upstream, 4, async (tick, db, env) => {
    if (tick === atSave) {
      // Mid first pass: the project's out-* folders are still waiting.
      midPass = one(db, "SELECT count(*) AS n FROM private_gallery_queue WHERE path LIKE '%/out-%' AND done=0").n
      shownBefore.push(...(await timeline(env)))
      refused = await call(env, "POST", { text: "Shared\n**" })
      saved = await call(env, "POST", { text: "# generated frames\nBackups/video-project\n/夸克网盘/Shared" })
      savedAt = Date.now()
      // Before any sweep has run, reads already leave covered media out.
      shownAfter.push(...(await timeline(env)))
      // The next full-lane folders are covered ones: a step drops them, it does not fail on them.
      for (let i = 0; i < 3; i++) steps.push((await call(env, "POST", { mode: "full" }, "/step")).status)
      queuedAfterSteps = one(db, "SELECT count(*) AS n FROM private_gallery_queue WHERE path LIKE '%/out-%'").n
    }
    if (savedAt && !removedAt) errors.add(String(one(db, "SELECT error FROM private_gallery_state").error))
    if (tick === atRemove) {
      restored = await call(env, "POST", { text: "Backups/video-project" })
      removedAt = Date.now()
    }
  })
  assert.ok(midPass > 0, "rules were saved while covered folders were still queued")
  assert.equal(refused.status, 400)
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.json.data.rules, ["Backups/video-project", "Shared"])
  assert.equal(restored.json.data.restored, true)
  assert.ok(shownBefore.some((p) => p.includes("/Shared/")), "Shared was shown before the rule")
  assert.ok(shownAfter.length > 0 && !shownAfter.some((p) => p.includes("/Shared/") || p.includes("/video-project/")), "and hidden at once after it")
  assert.deepEqual(steps, [200, 200, 200])
  assert.ok(queuedAfterSteps >= 0 && queuedAfterSteps < midPass, "steps dropped covered folders before any sweep")
  assert.deepEqual([...errors], [""], "the scanner drops covered folders instead of failing on them")
  const listedAfter = listings.filter((l) => l.at > savedAt && l.at < removedAt && covered.has(l.fid))
  assert.deepEqual(listedAfter, [], "no covered folder is listed once the rule is saved")
  const paths = (sql.prepare("SELECT full_path FROM private_gallery_items").all() as any[]).map((r) => r.full_path)
  assert.ok(!paths.some((p) => p.includes("/video-project/")), "frames are gone")
  assert.equal(paths.filter((p) => p.startsWith(ROOT + "/Family/")).length, 6, "family photos stay")
  assert.equal(paths.filter((p) => p.startsWith(ROOT + "/Shared/")).length, 4, "the removed Shared rule came back with the next pass")
  assert.equal(Number(one(sql, "SELECT count(*) AS n FROM private_gallery_queue WHERE path LIKE '%/video-project%'").n), 0)
  const state = one(sql, "SELECT * FROM private_gallery_state")
  assert.equal(Number(state.done), 1, "the pass completed")
  assert.ok(Number(state.epoch) >= 2, "removing a rule made the next complete pass due")
  const stats = JSON.parse(one(sql, "SELECT payload FROM private_gallery_stats").payload)
  assert.equal(stats.reduce((n: number, m: any) => n + Number(m.n), 0), 10, "stats count only what is shown")
})

test("every sweep statement reaches rows by rowid, even without ANALYZE statistics", () => {
  const sql = new DatabaseSync(":memory:")
  for (const s of gallerySchema) sql.exec(s)
  // Production shape: one scope, many rows, and no sqlite_stat1 (D1 keeps none).
  const add = sql.prepare("INSERT INTO private_gallery_items(scope,epoch,fid,full_path,folder,name,kind,day,date_source,size,tag,thumb_enc,shuffle) VALUES('S',1,?,?,'/r','n','image','2024-01-01','name',1,'','',?)")
  for (let i = 0; i < 3000; i++) add.run("f" + i, "/r/n" + i, i)
  const plan = (q: string) => (sql.prepare("EXPLAIN QUERY PLAN " + q).all(...Array(q.split("?").length - 1).fill(1)) as any[]).map((r) => r.detail).join(" | ")
  for (const table of ["private_gallery_items", "private_gallery_queue"]) {
    for (const q of [gallerySweepScanSql(table, "rowid"), gallerySweepDeleteSql(table, 1), gallerySweepDeleteSql(table, 90)]) {
      const p = plan(q)
      assert.match(p, /USING INTEGER PRIMARY KEY \(rowid[>=]\?\)/, p)
      assert.doesNotMatch(p, /USING (COVERING )?INDEX|TEMP B-TREE|^SCAN/, p)
    }
  }
  assert.match(plan(galleryDropFolderSql), /private_gallery_queue_path/)
})

test("the sweep stops for the day at its read limit and resumes the next day", async () => {
  const sql = new DatabaseSync(":memory:")
  for (const s of gallerySchema) sql.exec(s)
  sql.exec(gallerySettingsSchema)
  sql.prepare("INSERT INTO private_gallery_state(scope,epoch,done,stats_dirty) VALUES('cur',1,1,'')").run()
  const add = sql.prepare("INSERT INTO private_gallery_items(scope,epoch,fid,full_path,folder,name,kind,day,date_source,size,tag,thumb_enc,shuffle) VALUES('cur',1,?,?,?,'n.jpg','image','2024-01-01','name',1,'','',0)")
  for (let i = 0; i < 400; i++) add.run("f" + i, ROOT + (i % 2 ? "/Shared/" : "/Family/") + i + ".jpg", ROOT + (i % 2 ? "/Shared" : "/Family"))
  const rules = ["Shared"]
  const g = { db: fakeD1(sql), scope: "cur", ignored: compileGalleryExcludes(rules), excludes: { text: "", rules, errors: [] } }
  let runs = 0
  while (await sweepGalleryExcludes(g, START, 50, 300)) runs++
  const marker = () => JSON.parse(one(sql, "SELECT value FROM private_gallery_settings WHERE key='exclude_sweep'").value)
  assert.ok(runs > 0 && marker().phase !== "done", "paused before finishing")
  assert.ok(marker().reads >= 300 && marker().reads < 300 + 50 + 200, "stopped right after crossing the limit")
  while (await sweepGalleryExcludes(g, START + DAY, 50, 300)) runs++
  assert.equal(marker().phase, "done", "the next day's allowance finishes it")
  assert.equal(Number(one(sql, "SELECT count(*) AS n FROM private_gallery_items WHERE full_path LIKE '%/Shared/%'").n), 0)
})
