import assert from "node:assert/strict"
import { test } from "node:test"
import type { DatabaseSync } from "node:sqlite"
import { galleryProgressSql, galleryRetryDelay } from "./gallery-memory"
import { DAY, START, folder, one, photos, simulate, type Upstream } from "./gallery-sim.testkit"

/**
 * Regression for audit invariant I-5 (full-lane liveness and the daily write budget),
 * driven through the real cron entry point on node:sqlite with a fake Quark TV API.
 *
 * Before the fix, a queued folder whose listing always failed was retried on every
 * 5-minute tick, kept its 1,600-unit reservation each time (38,454 of 40,000 units
 * gone by 03:55 UTC) and, sorting first, starved the folders behind it.
 */

const POISON = "P0000poison"
const GOOD = "Z0000good"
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
  // Nothing is charged before the first tick.
  const before = budgetAt.get(firstFail - 5 * 60000) ?? 0
  const after = budgetAt.get(firstFail)!
  assert.ok(after - before < 100, `failed attempt charged ${after - before} write units`)
  // The routine re-checks (the good album is hot, so every five minutes; the
  // root every half hour) cost about 4,000 units a day; the poison folder's at
  // most 12 refunded attempts add a few hundred, not 12 reservations of 1,600.
  assert.ok(unitsOn(sql, 0) < 6000, `whole day charged ${unitsOn(sql, 0)} write units`)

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
  // After the first two ticks: the root is listed, the albums are not yet.
  const outage = { from: START + 8 * 60000, to: START + 3 * DAY }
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
