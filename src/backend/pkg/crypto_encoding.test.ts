import assert from "node:assert/strict"
import { test } from "node:test"
import {
  decryptCompactValue,
  decryptConfigValue,
  deriveConfigEncryptionKey,
  encryptCompactValue,
  encryptConfigValue,
  fromHex,
  hexEncode,
} from "./crypto"

/**
 * The lookup-table hex helpers must be drop-in replacements (stored config
 * ciphertexts and digests depend on their exact output), and the compact
 * thumbnail cipher must read every row written in the old hex form.
 */

const oldHexEncode = (bytes: Uint8Array) => Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("")
const oldFromHex = (hex: string) => {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

test("hexEncode matches the previous implementation for every byte value and length", () => {
  const all = Uint8Array.from({ length: 256 }, (_, i) => i)
  assert.equal(hexEncode(all.buffer), oldHexEncode(all))
  for (let n = 0; n <= 64; n++) {
    const bytes = crypto.getRandomValues(new Uint8Array(n))
    assert.equal(hexEncode(bytes.buffer), oldHexEncode(bytes))
  }
})

test("fromHex matches parseInt for every pair over hex digits and lenient or invalid characters", () => {
  // parseInt is lenient (whitespace, signs, a valid prefix), so the fast path
  // must hand anything but two hex digits back to it unchanged.
  const alphabet = [..."0123456789abcdefABCDEF", " ", "\t", "+", "-", "g", "z", "x", "G", ":", "é", "中"]
  for (const a of alphabet) {
    for (const b of alphabet) {
      assert.deepEqual(fromHex(a + b), oldFromHex(a + b), JSON.stringify(a + b))
    }
  }
  const all = Uint8Array.from({ length: 256 }, (_, i) => i)
  assert.deepEqual(fromHex(oldHexEncode(all)), all)
  assert.deepEqual(fromHex(oldHexEncode(all).toUpperCase()), all)
  // Odd lengths truncate (new Uint8Array(1.5) has length 1) in both versions.
  for (const odd of ["a", "abc", "abcde"]) assert.deepEqual(fromHex(odd), oldFromHex(odd), odd)
})

test("compact cipher round-trips, stays shorter, never contains ':' and rejects tampering", async () => {
  const key = await deriveConfigEncryptionKey("private-gallery-v1:fixture-secret")
  const other = await deriveConfigEncryptionKey("private-gallery-v1:other-secret")
  const samples = ["", "a", "https://thumbnail.example.invalid/p/abc?sign=缩略图&x=1", "图".repeat(700), "x".repeat(4096)]
  for (const plain of samples) {
    const compact = await encryptCompactValue(plain, key)
    const legacy = await encryptConfigValue(plain, key)
    assert.ok(!compact.includes(":"))
    assert.ok(compact.length < legacy.length, `${compact.length} < ${legacy.length}`)
    assert.equal(await decryptCompactValue(compact, key), plain)
    // Rows written before the change are still readable through the new reader.
    assert.equal(await decryptCompactValue(legacy, key), plain)
    await assert.rejects(decryptCompactValue(compact, other))
    const bytes = Uint8Array.from(atob(compact), (c) => c.charCodeAt(0))
    for (const at of [0, 11, 12, bytes.length - 1]) {
      const flipped = bytes.slice()
      flipped[at] ^= 1
      await assert.rejects(decryptCompactValue(btoa(String.fromCharCode(...flipped)), key), `flip byte ${at}`)
    }
  }
  for (const garbage of ["abc", "", "!!!!", btoa("too short")]) await assert.rejects(decryptCompactValue(garbage, key))
})

test("a thumbnail ciphertext written by the previous code decrypts unchanged", async () => {
  // Produced by encryptConfigValue() before the lookup-table helpers.
  const stored =
    "72404c4f71a0eeaa32a112e1:3cc441ee0a999f9ba74788a441ffb5f68dbfba7da0841d9a81537b0ec9652da13a82856ef5c0ce1fa804b504d3457588421daf2c648385de2055313d55eb3ce1fb214cc43a70997275aa"
  const key = await deriveConfigEncryptionKey("private-gallery-v1:fixture-secret")
  const plain = "https://thumbnail.example.invalid/p/abc?sign=缩略图&x=1"
  assert.equal(await decryptConfigValue(stored, key), plain)
  assert.equal(await decryptCompactValue(stored, key), plain)
})
