// @ts-nocheck -- audit probe (real setupRouter, no network); kept out of `pnpm lint`.
// Invariant (from fd1c4e0): a complete request body is never answered with 503 "retry".
// Failed on the audited code (fixed in 3037321, passes since): readJsonBody compares the decoded text length (the UTF-8 BOM is
// stripped by Request.text()) with the Content-Length byte count, so a complete BOM-prefixed JSON body is
// classified as truncated and every retry gets 503 + X-OpenList-Retry: body.
import assert from "node:assert/strict"
import { test } from "node:test"
import { Hono } from "hono"
import { setupRouter } from "../../../src/backend/server/router.ts"

test("a complete JSON body with a UTF-8 BOM is handled like the same body without it", async () => {
  const api = new Hono()
  setupRouter(api)
  const app = new Hono()
  app.route("/api", api)
  const json = new TextEncoder().encode(JSON.stringify({ username: "u", password: "p" }))
  const status: Record<string, number> = {}
  for (const [label, bytes] of [["plain", json], ["bom", new Uint8Array([0xef, 0xbb, 0xbf, ...json])]] as const) {
    const req = new Request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(bytes.length) },
      body: bytes,
    })
    status[label] = (await app.request(req, undefined, {} as any)).status
  }
  assert.notEqual(status.plain, 503)
  assert.equal(status.bom, status.plain)
})
