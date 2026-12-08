import { GALLERY_ROOT } from "./gallery-memory-model"

// 「排除目录」: folders the owner does not want in the album at all (generated
// frames, downloads, shares, software caches). Unlike an access rule this is
// not a security boundary and does not change the index scope, so editing the
// list never forces a rebuild: excluded folders are skipped by the scanner,
// hidden from every read at once, and their rows are swept in the background.
//
// One rule per line, relative to the gallery root ("/夸克网盘/" optional):
//   来自：分享              that folder and everything below it
//   我的备份/*/out-*        "*" matches within one folder name
//   **/node_modules         "**" matches any number of folders (also none)
//   # comment               blank lines and lines starting with # are ignored
// A rule names folders; a path is excluded when it, or any folder above it,
// matches a rule.
export const GALLERY_EXCLUDE_MAX_RULES = 200, GALLERY_EXCLUDE_MAX_RULE = 300, GALLERY_EXCLUDE_MAX_TEXT = 20000

export type GalleryExcludes = { text: string; rules: string[]; errors: string[] }

const escape = (s: string) => s.replace(/[\\^$.+?()[\]{}|]/g, "\\$&")

export function normalizeGalleryExcludeRule(line: string): string | null {
  let s = line.trim().replace(/\\/g, "/")
  if (!s || s.startsWith("#")) return null
  const root = GALLERY_ROOT.slice(1)
  const parts = s.split("/").filter(Boolean)
  if (parts[0] === root) parts.shift()
  return parts.join("/")
}

export function parseGalleryExcludes(text: unknown): GalleryExcludes {
  const raw = String(text ?? "").replace(/\r\n?/g, "\n")
  const errors: string[] = [], rules: string[] = []
  if (raw.length > GALLERY_EXCLUDE_MAX_TEXT) errors.push("内容过长（最多 " + GALLERY_EXCLUDE_MAX_TEXT + " 字符）")
  for (const [i, line] of raw.split("\n").entries()) {
    const rule = normalizeGalleryExcludeRule(line)
    if (rule === null) continue
    const where = "第 " + (i + 1) + " 行"
    const segs = rule.split("/")
    if (!rule) errors.push(where + "：不能排除整个根目录")
    else if (rule.length > GALLERY_EXCLUDE_MAX_RULE) errors.push(where + "：规则过长")
    else if (segs.some((x) => x === "." || x === "..")) errors.push(where + "：不支持 . 或 ..")
    else if (segs.some((x) => x.includes("**") && x !== "**")) errors.push(where + "：** 必须单独作为一级目录")
    else if (segs.every((x) => x === "**")) errors.push(where + "：不能排除所有目录")
    else if (!rules.includes(rule)) rules.push(rule)
  }
  if (rules.length > GALLERY_EXCLUDE_MAX_RULES) errors.push("规则过多（最多 " + GALLERY_EXCLUDE_MAX_RULES + " 条）")
  return { text: raw, rules, errors }
}

function ruleSource(rule: string) {
  return rule
    .split("/")
    .map((seg) => (seg === "**" ? "(?:/[^/]+)*" : "/" + seg.split("*").map(escape).join("[^/]*")))
    .join("")
}

// One anchored regex for all rules. It matches a prefix of the path that ends
// at a folder boundary, so a rule covers the folder and everything below it.
export function compileGalleryExcludes(rules: readonly string[]): (path: string) => boolean {
  if (!rules.length) return () => false
  const re = new RegExp("^" + escape(GALLERY_ROOT) + "(?:" + rules.map(ruleSource).join("|") + ")(?:/|$)")
  return (path: string) => re.test(path)
}
