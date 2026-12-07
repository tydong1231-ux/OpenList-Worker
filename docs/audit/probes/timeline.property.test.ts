// @ts-nocheck -- audit probe: needs `pnpm add -D fast-check`; kept out of `pnpm lint` until then.
// Property: keyset pagination over the gallery timeline returns every matching row exactly once, in order.
import { test } from "node:test"
import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import fc from "fast-check"
import { timelineQuery } from "../../../src/backend/server/gallery-memory"

const SCHEMA = `CREATE TABLE private_gallery_items (scope TEXT NOT NULL, epoch INTEGER NOT NULL, fid TEXT NOT NULL, full_path TEXT NOT NULL, folder TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, day TEXT NOT NULL, date_source TEXT NOT NULL, size INTEGER NOT NULL, tag TEXT NOT NULL, thumb_enc TEXT NOT NULL, shuffle INTEGER NOT NULL, source_updated TEXT NOT NULL DEFAULT '', thumb_checked INTEGER NOT NULL DEFAULT 0, duration_seconds REAL NOT NULL DEFAULT 0, PRIMARY KEY(scope,fid));
CREATE INDEX private_gallery_date ON private_gallery_items(scope,epoch,day DESC,fid);
CREATE INDEX private_gallery_stream ON private_gallery_items(scope,day DESC,fid);
CREATE INDEX private_gallery_stream_kind ON private_gallery_items(scope,kind,day DESC,fid);`

const item = fc.record({
  fid: fc.stringMatching(/^[a-c0-9]{1,3}$/),
  name: fc.constantFrom("a.jpg", "A.jpg", "b.JPG", "B.mov", "_x.png", "a.jpg ", "Z.heic", "zz.mp4"),
  day: fc.constantFrom("2024-01-05", "2024-01-31", "2024-02-01", "2023-12-31", "0000-00-00"),
  kind: fc.constantFrom("image", "video"),
  size: fc.constantFrom(0, 1, 2, 10, 10),
  folder: fc.constantFrom("/夸克网盘/a", "/夸克网盘/A", "/夸克网盘/b"),
  epoch: fc.constantFrom(1, 2),
})
const params = fc.record({
  sort: fc.constantFrom("new", "old", "name", "size", "bogus"),
  kind: fc.constantFrom(undefined, "image", "video"),
  month: fc.constantFrom(undefined, "2024-01", "0000-00", "2024-13"),
  q: fc.constantFrom(undefined, "a", "A", "  ", "夸克"),
  limit: fc.integer({ min: 1, max: 4 }),
  minEpoch: fc.constantFrom(1, 2),
})
const nocase = (s: string) => s.replace(/[A-Z]/g, c => c.toLowerCase())   // SQLite NOCASE folds ASCII only
const bin = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

function page(db: DatabaseSync, p: any, cursor: { key: string; fid: string } | null) {
  const plan = timelineQuery({ sort: p.sort, kind: p.kind, month: p.month, q: p.q, key: cursor?.key, fid: cursor?.fid })
  const indexed = p.kind === "image" || p.kind === "video" ? "private_gallery_stream_kind" : "private_gallery_stream"
  const limit = p.limit + 1
  let items: any[]
  if (plan.sort === "new") {   // mirrors GET /timeline (gallery-memory.ts:647-655)
    const base = "SELECT * FROM private_gallery_items INDEXED BY " + indexed + " WHERE scope=? AND +epoch>=?" + plan.baseWhere
    const args = ["s", p.minEpoch, ...plan.baseArgs], order = " ORDER BY day DESC,fid ASC LIMIT "
    if (plan.cursor) {
      const same = db.prepare(base + " AND day=? AND fid>?" + order + limit).all(...args, plan.cursor.key, plan.cursor.fid)
      const rest = same.length < limit ? db.prepare(base + " AND day<?" + order + (limit - same.length)).all(...args, plan.cursor.key) : []
      items = same.concat(rest)
    } else items = db.prepare(base + order + limit).all(...args)
  } else items = db.prepare("SELECT * FROM private_gallery_items WHERE scope=? AND epoch>=?" + plan.where + " ORDER BY " + plan.order + " LIMIT " + limit).all("s", p.minEpoch, ...plan.args)
  const out = items.slice(0, p.limit), last: any = out[out.length - 1]
  return { out, next: items.length > p.limit && last ? { key: plan.key(last), fid: last.fid } : null }
}

function expected(rows: any[], p: any) {
  const sort = ["new", "old", "name", "size"].includes(p.sort) ? p.sort : "new"
  let r = rows.filter(x => x.epoch >= p.minEpoch)
  if (p.kind === "image" || p.kind === "video") r = r.filter(x => x.kind === p.kind)
  if (p.month === "0000-00") r = r.filter(x => x.day === "0000-00-00")
  else if (/^(19|20)\d{2}-(0[1-9]|1[0-2])$/.test(p.month || "")) r = r.filter(x => x.day.slice(0, 7) === p.month)
  const q = String(p.q || "").trim()
  if (q) r = r.filter(x => [x.name, x.folder, ""].some(v => v.toLowerCase().includes(q.toLowerCase())))
  const oldKey = (d: string) => (d === "0000-00-00" ? "9999-99-99" : d)
  r.sort((a, b) =>
    sort === "new" ? bin(b.day, a.day) || bin(a.fid, b.fid)
    : sort === "old" ? bin(oldKey(a.day), oldKey(b.day)) || bin(a.fid, b.fid)
    : sort === "name" ? bin(nocase(a.name), nocase(b.name)) || bin(a.fid, b.fid)
    : (b.size - a.size) || bin(a.fid, b.fid))
  return r.map(x => x.fid)
}

test("timeline keyset pagination: every matching item exactly once, in order", () => {
  fc.assert(fc.property(fc.uniqueArray(item, { selector: x => x.fid, maxLength: 25 }), params, (rows, p) => {
    const db = new DatabaseSync(":memory:")
    db.exec(SCHEMA)
    const ins = db.prepare("INSERT INTO private_gallery_items(scope,epoch,fid,full_path,folder,name,kind,day,date_source,size,tag,thumb_enc,shuffle) VALUES('s',?,?,?,?,?,?,?,'cloud',?,'','',0)")
    for (const x of rows) ins.run(x.epoch, x.fid, x.folder + "/" + x.name, x.folder, x.name, x.kind, x.day, x.size)
    const got: string[] = []
    let cursor: any = null
    for (let i = 0; i < 100; i++) { const r = page(db, p, cursor); got.push(...r.out.map((x: any) => x.fid)); if (!r.next) break; cursor = r.next }
    db.close()
    assert.deepEqual(got, expected(rows, p))
  }), { numRuns: 3000, seed: 20261207 })
})
