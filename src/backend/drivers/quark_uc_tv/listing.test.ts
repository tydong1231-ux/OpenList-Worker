import assert from "node:assert/strict"
import { test } from "node:test"
import { ClientQuarkUcTv } from "./util"
import type { DriverQuarkUcTvAddition } from "./types"

/**
 * Upstream-response robustness of the Quark TV client (audit I-14 and the
 * response-classification findings).
 *
 * getFiles used to page until the upstream said stop: an upstream that ignores
 * page_index while total_count is missing or a string kept it paging (with
 * duplicates) until the Workers subrequest limit. A non-numeric `status` became
 * NaN and passed as success, and "未过期" / "not expired" read as an expired QR.
 */

const addition = (): DriverQuarkUcTvAddition => ({
  variant: "quark",
  refresh_token: "r",
  access_token: "a",
  device_id: "0123456789abcdef0123456789abcdef",
  link_method: "streaming",
})

async function withFetch<T>(handler: (url: URL) => Response, fn: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async (input: any) => {
    // Stands in for the Workers subrequest limit, so a runaway loop fails instead of hanging.
    if (++calls > 2000) throw new Error("runaway listing")
    return handler(new URL(String(input)))
  }) as typeof fetch
  try {
    return await fn()
  } finally {
    globalThis.fetch = original
  }
}

const entry = (i: number) => ({ fid: "f" + i, filename: "file" + i + ".jpg", isdir: 0, size: 1 })

/** total_count encodings seen or plausible upstream; undefined = field absent. */
const TOTALS: Record<string, (n: number) => unknown> = {
  number: (n) => n,
  string: (n) => String(n),
  absent: () => undefined,
  null: () => null,
  empty: () => "",
  negative: () => -1,
  garbage: () => "many",
}

test("getFiles terminates with exactly the unique entries for every count, total encoding and paging behaviour", async () => {
  for (const n of [0, 1, 99, 100, 101, 199, 200, 250, 300, 1001]) {
    for (const [encoding, totalOf] of Object.entries(TOTALS)) {
      for (const paging of ["correct", "ignores page_index", "overlapping pages"] as const) {
        let calls = 0
        const listing = await withFetch(
          (url) => {
            calls++
            const page = paging === "ignores page_index" ? 0 : Number(url.searchParams.get("page_index"))
            // Overlap: every page after the first starts with the previous page's last entry.
            const start = paging === "overlapping pages" && page > 0 ? page * 100 - 1 : page * 100
            const files = Array.from({ length: Math.max(0, Math.min(n, start + 100) - start) }, (_, i) => entry(start + i))
            const total = totalOf(n)
            return Response.json({ status: 200, errno: 0, data: total === undefined ? { files } : { total_count: total, files } })
          },
          () => new ClientQuarkUcTv(addition()).getFiles("0"),
        )
        const label = `n=${n} total=${encoding} paging=${paging}`
        const fids = listing.map((f) => f.fid)
        assert.equal(new Set(fids).size, fids.length, `${label}: duplicates`)
        // A wrong-but-valid total (negative/garbage are ignored, absent falls back
        // to short pages) may end early only when the upstream misbehaves too.
        const expected = paging === "ignores page_index" ? Math.min(n, 100) : n
        assert.deepEqual(fids, Array.from({ length: expected }, (_, i) => "f" + i), label)
        assert.ok(calls <= Math.ceil(n / 99) + 2, `${label}: ${calls} upstream calls`)
      }
    }
  }
})

test("getFiles gives up with an explicit error instead of paging forever", async () => {
  let calls = 0
  await withFetch(
    (url) => {
      calls++
      const page = Number(url.searchParams.get("page_index"))
      return Response.json({ status: 200, errno: 0, data: { files: Array.from({ length: 100 }, (_, i) => entry(page * 100 + i)) } })
    },
    () => assert.rejects(new ClientQuarkUcTv(addition()).getFiles("0"), (e: any) => e.diagnostic === "LISTING_TOO_LONG"),
  )
  assert.equal(calls, 1000)
})

test("a present but non-numeric status is an upstream failure, not success", async () => {
  const list = (body: any) =>
    withFetch(() => Response.json(body), () => new ClientQuarkUcTv(addition()).getIndexPage("0", 0))
  const files = [entry(1)]
  for (const status of ["error", "OK", "", true, {}, [], 2.5]) {
    await assert.rejects(list({ status, errno: 0, data: { files } }), (e: any) => /^UPSTREAM_HTTP_200_STATUS_unknown_ERRNO_0$/.test(e.diagnostic), String(status))
  }
  // Unchanged: numeric, numeric-string and absent statuses are accepted.
  for (const body of [{ status: 200, errno: 0 }, { status: "200", errno: "0" }, { errno: 0 }, { status: null, errno: 0 }]) {
    assert.equal((await list({ ...body, data: { files } })).files.length, 1, JSON.stringify(body))
  }
})

test("QR polling: negated expiry is not an expired QR code", async () => {
  const poll = (info: string) =>
    withFetch(
      () => Response.json({ status: -1, errno: 11002, error_info: info }, { status: 400 }),
      () => new ClientQuarkUcTv({ variant: "quark", refresh_token: "" }).completeLogin("example-query"),
    )
  const cases: [string, string][] = [
    ["二维码未过期，等待扫码", "SCAN_PENDING"],
    ["二维码尚未过期，等待确认", "SCAN_PENDING"],
    ["QR code not expired, waiting for confirmation", "SCAN_PENDING"],
    ["QR code has not expired; not scanned", "SCAN_PENDING"],
    ["not expired", "GET_CODE_UPSTREAM_HTTP_400_STATUS_-1_ERRNO_11002"],
    ["授权码Code二维码过期", "QR_EXPIRED"],
    ["二维码已过期，未扫码", "QR_EXPIRED"],
    ["QR code expired", "QR_EXPIRED"],
  ]
  for (const [info, diagnostic] of cases) {
    await assert.rejects(poll(info), (e: any) => e.diagnostic === diagnostic, info)
  }
})
