import assert from "node:assert/strict"
import { test } from "node:test"
import { Hono } from "hono"
import { adminRouter } from "./admin"
import { getDb, saveDb } from "../internal/model/db"

/**
 * 回归：后台编辑夸克 TV 存储时，驱动初始化过程中刷新并轮换了 token。
 *
 * getDriver 曾在 try/finally 里 `return getOrCreateDriver(...)` 而没有 await，
 * finally 在初始化完成前就撤销了「延迟落库」，于是 persistQuarkState 走直接落库
 * 分支，发现库里的 modified 与本次提交不一致而抛错：接口返回 500，新 token 被丢弃，
 * 库里留下已经用过的旧 refresh token。
 */

const DEVICE_ID = "0123456789abcdef0123456789abcdef"

function jsonResponse(body: any): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  })
}

test("storage/update 夸克 TV：初始化时轮换的 token 与提交的修改都落库", async () => {
  const stored = { refresh_token: "rt1", access_token: "", device_id: DEVICE_ID, root_folder_id: "0" }
  const env: any = {}
  await saveDb(
    {
      settings: [{ key: "token", value: "admin-token" }],
      users: [],
      storages: [
        {
          id: 8,
          driver: "QuarkTV",
          mount_path: "/quark",
          addition: JSON.stringify(stored),
          disabled: false,
          modified: "2026-01-01T00:00:00.000Z",
        },
      ],
      shares: [],
      metas: [],
    },
    env,
  )
  const app = new Hono()
  app.route("/api/admin", adminRouter)

  const tokenCalls: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith("/token")) {
      tokenCalls.push(url.pathname)
      return jsonResponse({ code: 200, data: { access_token: "at2", refresh_token: "rt2" } })
    }
    return jsonResponse({})
  }) as typeof fetch

  let body: any
  try {
    const res = await app.request(
      "/api/admin/storage/update",
      {
        method: "POST",
        headers: { Authorization: "Bearer admin-token", "Content-Type": "application/json" },
        body: JSON.stringify({
          id: 8,
          driver: "QuarkTV",
          mount_path: "/quark",
          addition: JSON.stringify({ ...stored, root_folder_id: "abc" }),
        }),
      },
      env,
    )
    body = await res.json()
  } finally {
    globalThis.fetch = originalFetch
  }

  assert.equal(body.code, 200, `admin update failed: ${body.message}`)
  assert.equal(tokenCalls.length, 1)
  const db: any = await getDb(env)
  const saved = (db.storages || []).find((s: any) => s.id === 8)
  const addition = JSON.parse(saved.addition)
  assert.equal(addition.refresh_token, "rt2")
  assert.equal(addition.access_token, "at2")
  assert.equal(addition.root_folder_id, "abc")
})
