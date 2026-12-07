import assert from "node:assert/strict"
import { test } from "node:test"
import { Hono } from "hono"
import { adminRouter } from "./admin"
import { getDb, saveDb } from "../internal/model/db"
import { getDriver } from "../internal/op/storage"

/**
 * 回归：驱动回写（这里是 OneDrive 每次初始化都会轮换的 refresh token）只能改动
 * 它自己的字段。
 *
 * 旧实现把库里的旧 addition 整份复制给 in-flight 配置，于是后台对 OneDrive 存储的
 * 任何修改都返回 200，实际存下的却是旧值。
 */

const STORED = {
  refresh_token: "r1",
  root_folder_path: "/",
  region: "global",
  client_id: "cid",
  client_secret: "cs",
  redirect_uri: "https://example.invalid/cb",
  chunk_size: 5,
}

function jsonResponse(body: any): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  })
}

async function withTokenStub<T>(fn: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith("/oauth2/v2.0/token") || url.pathname.endsWith("/renewapi")) {
      return jsonResponse({ access_token: "a2", refresh_token: "r2", expires_in: 3600 })
    }
    return jsonResponse({})
  }) as typeof fetch
  try {
    return await fn()
  } finally {
    globalThis.fetch = originalFetch
  }
}

async function seed(id: number, modified: string): Promise<any> {
  const env: any = {}
  await saveDb(
    {
      settings: [{ key: "token", value: "admin-token" }],
      users: [],
      storages: [
        { id, driver: "Onedrive", mount_path: "/od", addition: JSON.stringify(STORED), disabled: false, modified },
      ],
      shares: [],
      metas: [],
    },
    env,
  )
  return env
}

test("storage/update OneDrive：初始化时轮换 token 不会撤销本次提交的修改", async () => {
  const env = await seed(7, "2026-01-01T00:00:00.000Z")
  const app = new Hono()
  app.route("/api/admin", adminRouter)

  const body: any = await withTokenStub(async () => {
    const res = await app.request(
      "/api/admin/storage/update",
      {
        method: "POST",
        headers: { Authorization: "Bearer admin-token", "Content-Type": "application/json" },
        body: JSON.stringify({
          id: 7,
          driver: "Onedrive",
          mount_path: "/od",
          addition: JSON.stringify({ ...STORED, root_folder_path: "/new" }),
        }),
      },
      env,
    )
    return res.json()
  })

  assert.equal(body.code, 200, `admin update failed: ${body.message}`)
  const db: any = await getDb(env)
  const saved = JSON.parse(db.storages.find((s: any) => s.id === 7).addition)
  assert.equal(saved.root_folder_path, "/new")
  assert.equal(saved.refresh_token, "r2")
})

test("OneDrive 正常初始化：只把轮换的 token 补进库里，其它字段保持原样", async () => {
  const env = await seed(9, "2026-02-01T00:00:00.000Z")
  const storage = (await getDb(env)).storages.find((s: any) => s.id === 9)

  await withTokenStub(() => getDriver("Onedrive", storage))

  const db: any = await getDb(env)
  const saved = JSON.parse(db.storages.find((s: any) => s.id === 9).addition)
  assert.deepEqual(saved, { ...STORED, refresh_token: "r2" })
})
