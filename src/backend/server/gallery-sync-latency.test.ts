import assert from "node:assert/strict"
import { test } from "node:test"
import type { DatabaseSync } from "node:sqlite"
import { GALLERY_HOT_PER_TICK } from "./gallery-memory"
import { DAY, START, one, simulate, type Upstream } from "./gallery-sim.testkit"

/**
 * Incremental sync latency, driven through the real cron on every five-minute
 * tick of the day. The folders holding the newest photos (hot) and the root are
 * re-checked first on each tick, at most GALLERY_HOT_PER_TICK of them; one more
 * page goes to every other folder or to the full pass. A tick that indexes a
 * page does no further page.
 */

const MIN = 60000
const photo = (fid: string, day: string, i: number) => ({ fid, filename: "IMG_" + day.replace(/-/g, "") + "_" + String(100000 + i) + ".jpg", isdir: 0, size: 1000, created_at: 1704067200000, updated_at: 1704067200000 })
const album = (fid: string, name: string) => ({ fid, filename: name, isdir: 1 })
const seen = (sql: DatabaseSync, fid: string) => !!one(sql, "SELECT fid FROM private_gallery_items WHERE fid=?", fid).fid
const units = (sql: DatabaseSync, d: number) => Number(one(sql, "SELECT write_units FROM private_gallery_budget WHERE day=?", new Date(START + d * DAY).toISOString().slice(0, 10)).write_units || 0)
const perTick = (listings: { at: number }[]) => {
  const n = new Map<number, number>()
  for (const l of listings) n.set(l.at, (n.get(l.at) || 0) + 1)
  return n
}

test("new photos in the camera folder are indexed within one tick, day and night; a new album within the root re-check", async (t) => {
  const CAMERA = "C0000camera", NEW_ALBUM = "N0000trip", OLD = ["O0000a", "O0000b", "O0000c", "O0000d"]
  // Uploads at odd minutes across two days, including UTC night (Beijing early morning).
  const uploads = [17, 183, 401, 583, 777, 1033, 1093, 1207, 1381, 1439, 1501, 1990, 2333, 2689, 2861].map((m, i) => ({
    fid: "U" + String(i).padStart(3, "0"),
    at: START + DAY + m * MIN + 7000,
    day: m < 1440 ? "2026-12-09" : "2026-12-10",
  }))
  const NEW_AT = START + DAY + 900 * MIN + 13000, LATE_AT = START + DAY / 2
  const camera = Array.from({ length: 70 }, (_, i) => photo("c" + i, "2026-12-0" + (1 + (i % 7)), i))
  const upstream: Upstream = (fid, now) => {
    if (fid === "0") return [album(CAMERA, "camera"), ...OLD.map((f, i) => album(f, "old-" + i)), ...(now >= NEW_AT ? [album(NEW_ALBUM, "trip")] : [])]
    if (fid === CAMERA) return [...uploads.filter((u) => u.at <= now).reverse().map((u, i) => photo(u.fid, u.day, 500 + i)), ...camera]
    if (fid === NEW_ALBUM) return now >= NEW_AT ? [0, 1, 2].map((i) => photo("trip" + i, "2026-12-10", 900 + i)) : null
    const old = OLD.indexOf(fid)
    if (old >= 0) return [...(old === 0 && now >= LATE_AT ? [photo("late", "2019-05-01", 999)] : []), ...[0, 1, 2, 3, 4].map((i) => photo(fid + "p" + i, "2019-0" + (1 + old) + "-1" + i, i))]
    return null
  }
  const found = new Map<string, number>()
  const { sql, listings } = await simulate(t, upstream, 4, (tick, db) => {
    for (const id of [...uploads.map((u) => u.fid), "trip0", "late"]) if (!found.has(id) && seen(db, id)) found.set(id, tick)
  })

  for (const u of uploads) {
    const at = found.get(u.fid)
    assert.ok(at !== undefined, `${u.fid} indexed`)
    assert.ok(at - u.at <= 5 * MIN, `${u.fid} uploaded ${new Date(u.at).toISOString()} indexed after ${(at - u.at) / MIN} min`)
    // The tick that indexed it did no further page after that listing.
    const tickListings = listings.filter((l) => l.at === at + 1000)
    assert.equal(tickListings[tickListings.length - 1]?.fid, CAMERA, `${u.fid}: the indexing check ended its tick: ${tickListings.map((l) => l.fid)}`)
  }
  const trip = found.get("trip0")!
  assert.ok(trip !== undefined && trip - NEW_AT <= 35 * MIN, `a new album is found by the next root check: ${(trip - NEW_AT) / MIN} min`)
  // An old album is not hot: a photo added to it is found by its own turn in
  // the rotation, within its three-day re-check interval.
  const late = found.get("late")!
  assert.ok(late !== undefined && late - LATE_AT <= 3 * DAY, `late photo in an old album after ${(late - LATE_AT) / 3600000} h`)

  for (const [at, n] of perTick(listings)) assert.ok(n <= GALLERY_HOT_PER_TICK + 1, `${n} listings at ${new Date(at).toISOString()}`)
  // Routine cost stays a fraction of the daily write budget (40,000 units).
  for (let d = 1; d < 4; d++) assert.ok(units(sql, d) < 15000, `day ${d + 1} charged ${units(sql, d)} write units`)
})

test("many hot folders never starve the other folders, and each hot folder is still re-checked every few ticks", async (t) => {
  const HOT = Array.from({ length: 8 }, (_, i) => "H000" + i)
  const OLD = Array.from({ length: 30 }, (_, i) => "O" + String(i).padStart(4, "0"))
  const upstream: Upstream = (fid) => {
    if (fid === "0") return [...HOT.map((f, i) => album(f, "hot-" + i)), ...OLD.map((f, i) => album(f, "old-" + i))]
    const h = HOT.indexOf(fid)
    // Each hot album holds 8 of the 64 newest photos.
    if (h >= 0) return Array.from({ length: 8 }, (_, i) => photo(fid + "p" + i, "2026-12-0" + (1 + (i % 7)), i))
    if (OLD.includes(fid)) return [photo(fid + "p", "2018-03-03", 0)]
    return null
  }
  const checks = new Map<string, number[]>()
  let passDone = 0
  const { sql, listings } = await simulate(t, upstream, 2, (tick, db) => {
    if (!passDone && Number(one(db, "SELECT done FROM private_gallery_state").done) === 1) passDone = tick
  })
  for (const l of listings) if (l.lane === "recent") checks.set(l.fid, [...(checks.get(l.fid) || []), l.at])
  // 39 folders, one full-lane page every other tick.
  assert.ok(passDone > 0 && passDone < START + 8 * 3600000, "the first pass completes")
  for (const fid of HOT) {
    const at = (checks.get(fid) || []).filter((x) => x > passDone + 30 * MIN)
    const gaps = at.slice(1).map((x, i) => (x - at[i]) / MIN)
    assert.ok(at.length > 100 && Math.max(...gaps) <= 20, `${fid}: ${at.length} checks, longest gap ${Math.max(...gaps)} min`)
  }
  // Every other folder got its own incremental check soon after the pass.
  for (const fid of OLD) {
    const first = (checks.get(fid) || []).find((x) => x > passDone)
    assert.ok(first !== undefined && first - passDone <= 6 * 3600000, `${fid} checked ${first === undefined ? "never" : (first - passDone) / 3600000 + " h"} after the pass`)
  }
  for (const [at, n] of perTick(listings)) assert.ok(n <= GALLERY_HOT_PER_TICK + 1, `${n} listings at ${new Date(at).toISOString()}`)
  // The hot checks never take full-pass pages: at most one per tick.
  for (const [at, n] of perTick(listings.filter((l) => l.lane === "full"))) assert.ok(n <= 1, `${n} full-pass pages at ${new Date(at).toISOString()}`)
  assert.ok(units(sql, 1) < 20000, `day 2 charged ${units(sql, 1)} write units`)
})

test("on a day whose budget the other lanes have used up, the five-minute checks keep their share", async (t) => {
  const CAMERA = "C0000camera", OLD = Array.from({ length: 12 }, (_, i) => "O" + String(i).padStart(4, "0"))
  const HEAVY = START + DAY + 12 * 3600000
  const uploads = [12 * 60 + 33, 15 * 60 + 2, 18 * 60 + 47, 22 * 60 + 11, 23 * 60 + 52].map((m, i) => ({ fid: "U" + i, at: START + DAY + m * MIN + 5000 }))
  const camera = Array.from({ length: 70 }, (_, i) => photo("c" + i, "2026-12-0" + (1 + (i % 7)), i))
  const upstream: Upstream = (fid, now) => {
    if (fid === "0") return [album(CAMERA, "camera"), ...OLD.map((f, i) => album(f, "old-" + i))]
    if (fid === CAMERA) return [...uploads.filter((u) => u.at <= now).reverse().map((u, i) => photo(u.fid, "2026-12-09", 500 + i)), ...camera]
    if (OLD.includes(fid)) return [photo(fid + "p", "2018-03-03", 0)]
    return null
  }
  const found = new Map<string, number>()
  let passAtMidnight: any = null
  const { listings } = await simulate(t, upstream, 3, (tick, db) => {
    // A weekly pass starts at 11:30, and by noon it has used 30,000 of the 40,000 units.
    if (tick === HEAVY - 30 * MIN) db.exec("UPDATE private_gallery_state SET completed_at=completed_at-" + 8 * DAY)
    if (tick === START + 2 * DAY - 5 * MIN) passAtMidnight = one(db, "SELECT epoch,done FROM private_gallery_state")
    if (tick === HEAVY - 5 * MIN) db.exec("UPDATE private_gallery_budget SET write_units=30000 WHERE day='" + new Date(HEAVY).toISOString().slice(0, 10) + "'")
    for (const u of uploads) if (!found.has(u.fid) && seen(db, u.fid)) found.set(u.fid, tick)
  })
  for (const u of uploads) {
    const at = found.get(u.fid)
    assert.ok(at !== undefined && at - u.at <= 5 * MIN, `${u.fid} at ${new Date(u.at).toISOString()} indexed after ${at === undefined ? "never" : (at - u.at) / MIN} min`)
  }
  const after = listings.filter((l) => l.at >= HEAVY && l.at < START + 2 * DAY)
  assert.ok(after.length > 144, `hot checks kept running: ${after.length}`)
  assert.deepEqual([...new Set(after.map((l) => l.fid))].sort(), ["0", CAMERA].sort(), "only the camera folder and the root were listed for the rest of that day")
  assert.deepEqual([Number(passAtMidnight.epoch), Number(passAtMidnight.done)], [2, 0], "the second pass waited for the next day")
  // The next UTC day the pass resumes.
  const nextDay = listings.filter((l) => l.at >= START + 2 * DAY && l.lane === "full")
  assert.ok(nextDay.length > 0, "the full pass resumes the next day")
})
