import { Hono } from "hono"
import { getDb } from "../internal/model/db"
import { getDriver } from "../internal/op/storage"
import { DriverQuarkUcTv } from "../drivers/quark_uc_tv/driver"
import { galleryScopeForMount, pinGalleryMountIdentity } from "./gallery-mount-identity"
import { getDisableIndex } from "../internal/driver/storageopts"
import { getUserFromContext, getJwtSecret } from "./middlewares"
import { deriveConfigEncryptionKey, encryptCompactValue, decryptCompactValue, sha256 } from "../pkg/crypto"
import { assertSafeUrl, getTrustedHosts } from "../pkg/http"
import { parseGalleryExcludes, compileGalleryExcludes } from "./gallery-exclude"
import { GALLERY_ROOT, safeName, safeFid, mediaKind, mediaDate, mediaTags, safeThumb, stableHash, buildMemoryGroups, liveStillStem, chooseLivePair, mediaDurationSeconds, galleryErrorCode, type IndexedMedia } from "./gallery-memory-model"

export const galleryMemoryRouter = new Hono()
// Only one Quark page per step. No timers/cron or image/video downloads on the server.
// D1 writes include SQL index maintenance. Reserve a worst-case page, then reconcile with actual D1 metadata.
const DAILY_WRITE_BUDGET = 40000, PAGE_WRITE_RESERVE = 1600, PAGE_SIZE = 48, LEASE_MS = 180000, AUTO_REFRESH_MS = 7 * 24 * 60 * 60 * 1000
export const GALLERY_CRON = "*/5 * * * *"
const HOUR=3600000, THUMB_REFRESH_MS=7*24*HOUR
// Every tick re-checks the newest page of each hot folder (where the newest
// photos are) and, every half hour, the root. A minute of slack keeps the due
// time ahead of the next five-minute tick despite invocation delay.
export const GALLERY_HOT_RECHECK_MS=4*60000, GALLERY_ROOT_RECHECK_MS=29*60000
// At most this many hot/root checks per tick, so the work per tick and per day
// stays bounded however many folders are hot.
export const GALLERY_HOT_PER_TICK=3
// Hot checks keep a share of each UTC day's write budget: enough for every
// tick still to come today (a check that finds nothing writes about 9 rows)
// plus room to index new photos. The rotation and the full pass may only use
// what is above it, so a heavy day (a full pass refreshing thumbnails) paces
// itself through the day and never stops the five-minute checks.
export const GALLERY_HOT_CHECK_UNITS=12, GALLERY_HOT_INDEX_UNITS=8000
// Leave a small part of the existing shared cap for fresh uploads late in the
// day. This is NOT an extra allowance or another concurrent worker.
const FULL_WRITE_LIMIT=DAILY_WRITE_BUDGET-4000
// A folder that keeps failing backs off exponentially (per folder, shared by
// both lanes), so it costs a few attempts a day instead of one every tick.
// After PARK_AFTER consecutive failures, and only while the root still lists,
// the full lane parks it (done=2) so one unreadable folder cannot hold the
// pass open forever. The next pass starts again from the root.
const RETRY_CAP=24*HOUR, PARK_AFTER=8
const stateLaneColumns=["recent_pages INTEGER NOT NULL DEFAULT 0","recent_at INTEGER NOT NULL DEFAULT 0","last_full_pages INTEGER NOT NULL DEFAULT 0","last_full_dirs INTEGER NOT NULL DEFAULT 0"]
const S="private_gallery_state", Q="private_gallery_queue", I="private_gallery_items", B="private_gallery_budget"
const A="private_gallery_stats", R="private_gallery_read_budget"
const STATS_INTERVAL=2*HOUR, HEAVY_READ_BUDGET=500000
// Owner settings shared by every scope: "exclude" holds the 「排除目录」 rules,
// "exclude_sweep" the progress of removing rows those rules already cover.
const X="private_gallery_settings"
const settingsSchema="CREATE TABLE IF NOT EXISTS "+X+" (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)"
// Months whose totals may have changed since the last stats refresh, as
// ",YYYY-MM" entries appended in the same guarded batch as the media writes, so
// a refresh recounts only those months. "*" (the column default, and what an
// overflow collapses to) means "unknown: recount everything".
const STATS_DIRTY_CAP=1024, STATS_MONTHS_MAX=48
const appendDirty="stats_dirty=CASE WHEN length(stats_dirty)+length(?)>"+STATS_DIRTY_CAP+" THEN '*' ELSE stats_dirty||? END"
const statsSchema="CREATE TABLE IF NOT EXISTS "+A+" (scope TEXT PRIMARY KEY, signature TEXT NOT NULL, updated_at INTEGER NOT NULL, payload TEXT NOT NULL)"
// Recent-lane task selection walks these instead of the whole queue (audit P-3):
// a queue row's folder by path (also the thumbnail parent lookup), rows in
// last-checked order, and the few rows with an open incremental page or never
// checked by the recent lane (partial: they cost nothing for other rows).
export const galleryQueueIndexes=[
  "CREATE INDEX IF NOT EXISTS private_gallery_queue_path ON "+Q+"(scope,path,epoch)",
  "CREATE INDEX IF NOT EXISTS private_gallery_queue_checked ON "+Q+"(scope,epoch,checked_at,depth,fid)",
  "CREATE INDEX IF NOT EXISTS private_gallery_queue_open ON "+Q+"(scope,epoch) WHERE recent_page>0",
  "CREATE INDEX IF NOT EXISTS private_gallery_queue_new ON "+Q+"(scope,epoch,checked_at,depth,fid) WHERE recent_due<0",
]
const readBudgetSchema="CREATE TABLE IF NOT EXISTS "+R+" (day TEXT PRIMARY KEY, units INTEGER NOT NULL)"
const schema = [
  "CREATE TABLE IF NOT EXISTS "+S+" (scope TEXT PRIMARY KEY, epoch INTEGER NOT NULL DEFAULT 1, pages INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0, day TEXT NOT NULL DEFAULT '', day_pages INTEGER NOT NULL DEFAULT 0, lease TEXT NOT NULL DEFAULT '', lease_until INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '', completed_at INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0, recent_pages INTEGER NOT NULL DEFAULT 0, recent_at INTEGER NOT NULL DEFAULT 0, last_full_pages INTEGER NOT NULL DEFAULT 0, last_full_dirs INTEGER NOT NULL DEFAULT 0, stats_dirty TEXT NOT NULL DEFAULT '*')",
  "CREATE TABLE IF NOT EXISTS "+Q+" (scope TEXT NOT NULL, epoch INTEGER NOT NULL, fid TEXT NOT NULL, path TEXT NOT NULL, depth INTEGER NOT NULL, page INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0, next_check INTEGER NOT NULL DEFAULT 0, recent_page INTEGER NOT NULL DEFAULT 0, checked_at INTEGER NOT NULL DEFAULT 0, recent_due INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(scope,epoch,fid))",
  "CREATE INDEX IF NOT EXISTS private_gallery_queue_next ON "+Q+"(scope,epoch,done,depth,fid)",
  ...galleryQueueIndexes,
  "CREATE TABLE IF NOT EXISTS "+I+" (scope TEXT NOT NULL, epoch INTEGER NOT NULL, fid TEXT NOT NULL, full_path TEXT NOT NULL, folder TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, day TEXT NOT NULL, date_source TEXT NOT NULL, size INTEGER NOT NULL, tag TEXT NOT NULL, thumb_enc TEXT NOT NULL, shuffle INTEGER NOT NULL, source_updated TEXT NOT NULL DEFAULT '', thumb_checked INTEGER NOT NULL DEFAULT 0, duration_seconds REAL NOT NULL DEFAULT 0, PRIMARY KEY(scope,fid))",
  "CREATE INDEX IF NOT EXISTS private_gallery_shuffle ON "+I+"(scope,epoch,shuffle,fid)",
  "CREATE INDEX IF NOT EXISTS private_gallery_stream ON "+I+"(scope,day DESC,fid)",
  "CREATE INDEX IF NOT EXISTS private_gallery_stream_kind ON "+I+"(scope,kind,day DESC,fid)",
  "CREATE INDEX IF NOT EXISTS private_gallery_live_mov ON "+I+"(scope,folder,name COLLATE NOCASE) WHERE kind='video'",
  "CREATE TABLE IF NOT EXISTS "+B+" (day TEXT PRIMARY KEY, pages INTEGER NOT NULL DEFAULT 0, write_units INTEGER NOT NULL DEFAULT 0)",
]
const ok=(c:any,data:any)=>c.json({code:200,message:"success",data})
const fail=(c:any,msg:string,status:400|401|403|404|409|429|500|502|503=400)=>c.json({code:status,message:msg,data:null},status)
const galleryFailure=(c:any,e:unknown,message:string)=>{const code=galleryErrorCode(e);console.warn("[GalleryRead] "+code);return c.json({code:503,message:message+" ("+code+")",diagnostic:code,ray:(c.req.header("cf-ray")||"").match(/^[a-zA-Z0-9-]{1,40}$/)?.[0]||"",data:null},503)}
const norm=(p:any)=>"/"+String(p||"").split("/").filter(Boolean).join("/")
const under=(p:string,root:string)=>root==="/"||p===root||p.startsWith(root+"/")
const utcDay=()=>new Date().toISOString().slice(0,10)
const query=(db:any,sql:string,...params:any[])=>db.prepare(sql).bind(...params)
const rows=async(db:any,sql:string,...params:any[])=>((await query(db,sql,...params).all()).results||[]) as any[]
const first=async(db:any,sql:string,...params:any[])=>await query(db,sql,...params).first() as any
const missingTable=(e:unknown)=>/no such table/i.test(String((e as any)?.message||e))
function valuesSql(n:number,width:number){return Array.from({length:n},()=>"("+Array(width).fill("?").join(",")+")").join(",")}
// CROSS JOIN fixes the small input as the outer loop; +epoch is a residual
// filter, preventing SQLite from preferring the much wider epoch index.
export function galleryFidLookupSql(n:number){
  if(!Number.isInteger(n)||n<1||n>32)throw Error("GALLERY_FID_LOOKUP_COUNT")
  return "WITH requested(fid) AS (VALUES "+valuesSql(n,1)+") SELECT i.* FROM requested r CROSS JOIN "+I+" i WHERE i.scope=? AND i.fid=r.fid AND +i.epoch>=?"
}
async function rowsByFids(g:GalleryCtx,epoch:number,fids:string[]){
  const ids=[...new Set(fids)],out:any[]=[]
  for(let i=0;i<ids.length;i+=32){const part=ids.slice(i,i+32);out.push(...await rows(g.db,galleryFidLookupSql(part.length),...part,g.scope,epoch))}
  return out
}
export function galleryLiveLookupSql(n:number){
  if(!Number.isInteger(n)||n<1||n>20)throw Error("GALLERY_LIVE_LOOKUP_COUNT")
  return "WITH requested(fid,folder,mov,day) AS (VALUES "+valuesSql(n,4)+") SELECT r.fid FROM requested r WHERE (SELECT COUNT(*) FROM (SELECT 1 FROM "+I+" AS v INDEXED BY private_gallery_live_mov WHERE v.scope=? AND v.folder=r.folder AND v.kind='video' AND v.name COLLATE NOCASE=r.mov AND v.day=r.day AND +v.epoch>=? AND v.size>0 AND v.size<=104857600 LIMIT 2))=1"
}
export const galleryTaskCas="EXISTS (SELECT 1 FROM "+Q+" WHERE scope=? AND epoch=? AND fid=? AND path=? AND done=? AND page=? AND recent_page=? AND next_check=?)"
// Keep full pagination and incremental checks independent. The newest visible
// 64 media are read through the existing stream index, not a full items scan.
// An incremental page in progress continues first; otherwise recent media
// folders, root, newly discovered folders, then oldest checked folders.
// Each class is one bounded index probe (the queue holds every folder and
// almost all of them are due, so filtering it cost a full scan per tick).
// A probe returns its class's best row, or a row of a better class that that
// class's own probe returns too, so the best row of the union is the best of
// the whole queue: the last probe is simply the first due row by last check.
const recentDue="(q.recent_due<=? OR (?=1 AND q.checked_at>0 AND q.checked_at<=? AND q.recent_due>?))"
const pickHead="WITH hot AS MATERIALIZED (SELECT DISTINCT folder FROM (SELECT folder FROM "+I+" INDEXED BY private_gallery_stream WHERE scope=? AND +epoch>=? ORDER BY day DESC,fid ASC LIMIT 64)), pick AS ("
const pickOpen=(only:string)=>"SELECT q.* FROM "+Q+" q INDEXED BY private_gallery_queue_open WHERE q.scope=? AND q.epoch=? AND q.recent_page>0 AND q.recent_due<=?"+only
const pickHot=" UNION ALL SELECT q.* FROM hot h CROSS JOIN "+Q+" q INDEXED BY private_gallery_queue_path WHERE q.scope=? AND q.path=h.folder AND q.epoch=? AND q.recent_page=0 AND "+recentDue
const pickRoot=" UNION ALL SELECT q.* FROM "+Q+" q WHERE q.scope=? AND q.epoch=? AND q.fid='0' AND q.recent_page=0 AND "+recentDue
const pickNew=(only:string)=>" UNION ALL SELECT * FROM (SELECT q.* FROM "+Q+" q INDEXED BY private_gallery_queue_new WHERE q.scope=? AND q.epoch=? AND q.recent_due<0 AND q.recent_page=0"+only+" ORDER BY q.checked_at,q.depth,q.fid LIMIT 1)"
const pickChecked=(only:string)=>" UNION ALL SELECT * FROM (SELECT q.* FROM "+Q+" q INDEXED BY private_gallery_queue_checked WHERE q.scope=? AND q.epoch=? AND q.recent_due<=?"+only+" ORDER BY q.checked_at,q.depth,q.fid LIMIT 1)"
const pickTail=") SELECT pick.*,CASE WHEN path IN (SELECT folder FROM hot) THEN 0 WHEN fid='0' THEN 1 WHEN recent_due<0 THEN 2 ELSE 3 END AS priority FROM pick ORDER BY CASE WHEN recent_page>0 THEN 0 ELSE 1 END,priority,checked_at,depth,fid LIMIT 1"
export const galleryRecentTaskSql=pickHead+pickOpen("")+pickHot+pickRoot+pickNew("")+pickChecked("")+pickTail
// The cron splits the recent lane in two so that neither starves the other:
// hot folders and the root (priority 0 and 1) are checked first on every tick,
// and one more page goes to every other folder (newly discovered first, then
// the longest unchecked). Each is the same union restricted to its own rows.
const onlyHot=" AND (q.fid='0' OR q.path IN (SELECT folder FROM hot))",notHot=" AND q.fid<>'0' AND q.path NOT IN (SELECT folder FROM hot)"
export const galleryHotTaskSql=pickHead+pickOpen(onlyHot)+pickHot+pickRoot+pickTail
export const galleryRotationTaskSql=pickHead+pickOpen(notHot)+pickNew(notHot)+pickChecked(notHot)+pickTail
// A manual refresh may re-check hot folders and root early: last checked over
// 5 minutes ago and not due within the next 30.
export function galleryRecentTaskArgs(scope:string,visible:number,epoch:number,now:number,manual:boolean){
  const due=[now,manual?1:0,now-5*60000,now+30*60000]
  return [scope,visible,scope,epoch,now,scope,epoch,...due,scope,epoch,...due,scope,epoch,scope,epoch,now]
}
export function galleryHotTaskArgs(scope:string,visible:number,epoch:number,now:number){
  const due=[now,0,now-5*60000,now+30*60000]
  return [scope,visible,scope,epoch,now,scope,epoch,...due,scope,epoch,...due]
}
export function galleryRotationTaskArgs(scope:string,visible:number,epoch:number,now:number){
  return [scope,visible,scope,epoch,now,scope,epoch,scope,epoch,now]
}
export const galleryFullTaskSql="SELECT * FROM "+Q+" WHERE scope=? AND epoch=? AND done=0 AND next_check<=? ORDER BY depth,fid LIMIT 1"
export const galleryLaneTaskCas=galleryTaskCas.slice(0,-1)+" AND recent_due=? AND checked_at=?)"
const unfinished="EXISTS (SELECT 1 FROM "+Q+" q WHERE q.scope="+S+".scope AND q.epoch="+S+".epoch AND q.done=0)"
// Receipt is committed in the SAME guarded batch as the last full queue page.
// Only this path can set done or record completion; a recent scan cannot.
const completeFull=(pages:string,error:string,dirty=false)=>"UPDATE "+S+" SET pages="+pages+",done=CASE WHEN "+unfinished+" THEN 0 ELSE 1 END,completed_at=CASE WHEN "+unfinished+" THEN completed_at ELSE ? END,last_full_pages=CASE WHEN "+unfinished+" THEN last_full_pages ELSE "+pages+" END,last_full_dirs=CASE WHEN "+unfinished+" THEN last_full_dirs ELSE (SELECT COUNT(*) FROM "+Q+" q WHERE q.scope="+S+".scope AND q.epoch="+S+".epoch) END,lease='',lease_until=0,error="+error+(dirty?","+appendDirty:"")+" WHERE scope=? AND lease=?"
// Parameters: completed_at, dirty months (twice), scope, lease.
export const galleryCompleteFullSql=completeFull("pages+1","''",true)
// Parking the last open folder (done=2) finishes the pass the same way, without
// counting a page. Parameters: completed_at, error, scope, lease.
export const galleryParkFullSql=completeFull("pages","?")
// A pass whose last open folders an exclude rule dropped has no page left to
// commit its receipt; with no open folder and no lease it is finished here.
// Parameters: completed_at, scope, epoch, now.
export const galleryFinishFullSql="UPDATE "+S+" SET done=1,completed_at=?,last_full_pages=pages,last_full_dirs=(SELECT COUNT(*) FROM "+Q+" q WHERE q.scope="+S+".scope AND q.epoch="+S+".epoch) WHERE scope=? AND epoch=? AND done=0 AND pages>0 AND NOT "+unfinished+" AND (lease='' OR lease_until<?)"
export const galleryProgressSql="SELECT COUNT(*) AS directories,COALESCE(SUM(CASE WHEN done=1 THEN 1 ELSE 0 END),0) AS directories_done,COALESCE(SUM(CASE WHEN done=2 THEN 1 ELSE 0 END),0) AS directories_skipped,COALESCE(SUM(CASE WHEN checked_at>0 THEN 1 ELSE 0 END),0) AS recent_checked FROM "+Q+" WHERE scope=? AND epoch=?"
// While a full pass runs, every other tick's page goes to the recent lane.
export function galleryPrefersRecent(scheduledTime:number){return new Date(scheduledTime).getUTCMinutes()%10===0}
export function galleryLaneBudget(recent:boolean){return recent?DAILY_WRITE_BUDGET:FULL_WRITE_LIMIT}
export function galleryHotReserve(now:number){
  const ticks=Math.ceil((86400000-((now%86400000)+86400000)%86400000)/(5*60000))
  return ticks*GALLERY_HOT_PER_TICK*GALLERY_HOT_CHECK_UNITS+GALLERY_HOT_INDEX_UNITS
}
// The most write units today's counter may show for a lane to claim a page.
export function galleryLaneCeiling(recent:boolean,now:number,reserveHot:boolean){
  const cap=galleryLaneBudget(recent)
  return (reserveHot?Math.min(cap,DAILY_WRITE_BUDGET-galleryHotReserve(now)):cap)-PAGE_WRITE_RESERVE
}
// Delay before the next attempt after `failures` consecutive failures: the old
// fixed retry (5 min full, 30 min recent) doubling per failure, capped at a day.
export function galleryRetryDelay(failures:number,recent:boolean){
  const n=Math.min(Math.max(1,Math.floor(Number(failures)||0)),20)
  return Math.min(RETRY_CAP,(recent?30:5)*60000*2**(n-1))
}
export const galleryNeedsFullSql="SELECT 1 FROM "+S+" WHERE done=0 OR (done=1 AND completed_at<=?) LIMIT 1"



// The ordinary list API lets admins ignore password/read_users; the discovery index
// deliberately excludes *any* protected or hidden subtree so Memory cannot surface it.
// Recompute policy on every request. Changing ACLs or the mount makes old rows unreachable.
async function context(c:any) {return contextForOwner(c.env,await getUserFromContext(c))}
async function contextForOwner(env:any,user:any) {
  if(!user||user.disabled||user.role!==2||user.id==null||norm(user.base_path)!=="/") return null
  const db=env?.DB
  if(!db||typeof db.prepare!=="function") return null
  const config=await getDb(env)
  const storage=(config.storages||[]).find((s:any)=>!s.disabled&&norm(s.mount_path)===GALLERY_ROOT&&String(s.driver).toLowerCase().replace(/[^a-z0-9]/g,"")==="quarkuctv")
  if(!storage||getDisableIndex(storage)) return null
  let addition:any
  try{addition=typeof storage.addition==="string"?JSON.parse(storage.addition):storage.addition||{}}catch{return null}
  if(norm(addition.root_folder_path)!=="/") return null
  const blocked=(config.metas||[]).filter((m:any)=>String(m.password||"").trim()||String(m.hide||"").trim()||m.read_users?.length).map((m:any)=>norm(m.path))
  const nested=(config.storages||[]).filter((s:any)=>!s.disabled&&norm(s.mount_path)!==GALLERY_ROOT&&under(norm(s.mount_path),GALLERY_ROOT)).map((s:any)=>norm(s.mount_path))
  const excluded=[...new Set([...blocked,...nested])].sort()
  const inScope=(p:string)=>under(p,GALLERY_ROOT)&&!excluded.some(x=>under(p,x))
  if(!inScope(GALLERY_ROOT)) return null
  // The owner's 「排除目录」 rules hide folders without changing the scope.
  const [{scope,binding},excludes]=await Promise.all([galleryScopeForMount(db,user.id,storage,GALLERY_ROOT,excluded),readGalleryExcludes(db)])
  const ignored=compileGalleryExcludes(excludes.rules)
  const allowed=(p:string)=>inScope(p)&&!ignored(p)
  return {db,storage,scope,binding,allowed,ignored,excludes,hasProtectedSubtree:excluded.some(p=>under(p,GALLERY_ROOT)),secret:await getJwtSecret({env})}
}
async function readGalleryExcludes(db:any){
  try{return parseGalleryExcludes((await first(db,"SELECT value FROM "+X+" WHERE key='exclude'"))?.value||"")}
  catch(e){if(missingTable(e))return parseGalleryExcludes("");throw e}
}
type GalleryCtx=NonNullable<Awaited<ReturnType<typeof context>>>
async function getState(g:GalleryCtx) {
  const s=await first(g.db,"SELECT * FROM "+S+" WHERE scope=?",g.scope)
  if(!s)return s
  try {
    const budget=await first(g.db,"SELECT write_units FROM "+B+" WHERE day=?",utcDay())
    return {...s,budget_writes:Number(budget?.write_units||0)}
  }catch(e:any){if(!/no such (table|column)/i.test(String(e?.message||e)))throw e;return s}
}
// While refreshing, retain the preceding completed snapshot; hide missing media only after a complete pass.
const visibleEpoch=(s:any)=>Math.max(1,Number(s.epoch)-(s.done?0:1))
// Online, non-destructive: ADD COLUMN with a default rewrites no rows.
async function addColumns(db:any,table:string,cols:string[]){
  const existing=new Set((await rows(db,"PRAGMA table_info("+table+")")).map(x=>x.name))
  for(const col of cols)if(!existing.has(col.split(" ")[0]))try{await db.prepare("ALTER TABLE "+table+" ADD COLUMN "+col).run()}catch(e:any){if(!/duplicate column/i.test(String(e?.message||e)))throw e}
}
async function ensure(g:GalleryCtx) {
  let state:any
  try {state=await getState(g)}catch(e:any){if(!/no such table/i.test(String(e?.message||e)))throw e;await g.db.batch(schema.map(sql=>g.db.prepare(sql)));state=await getState(g)}
  // Upgrade an existing installation without dropping its media index.
  if((state && state.completed_at===undefined)||(!state && !(await rows(g.db,"PRAGMA table_info("+S+")")).some(x=>x.name==="completed_at"))){
    try{await g.db.prepare("ALTER TABLE "+S+" ADD COLUMN completed_at INTEGER NOT NULL DEFAULT 0").run()}catch(e:any){if(!/duplicate column/i.test(String(e?.message||e)))throw e}
    await g.db.batch(schema.filter(sql=>sql.startsWith("CREATE INDEX")||sql.includes("CREATE TABLE IF NOT EXISTS "+B)).map(sql=>g.db.prepare(sql)))
    state=await getState(g)
  }
  // Production is migrated before deployment; fresh installs have the columns.
  // This fallback also handles pre-existing databases of this fork.
  if(!state || state.revision===undefined){
    const additions:[[string,string[]],[string,string[]],[string,string[]]]=[[S,["revision INTEGER NOT NULL DEFAULT 0"]],[Q,["next_check INTEGER NOT NULL DEFAULT 0","recent_page INTEGER NOT NULL DEFAULT 0","checked_at INTEGER NOT NULL DEFAULT 0"]],[I,["source_updated TEXT NOT NULL DEFAULT ''","thumb_checked INTEGER NOT NULL DEFAULT 0"]]]
    for(const [table,cols] of additions)await addColumns(g.db,table,cols)
    await g.db.prepare("CREATE TABLE IF NOT EXISTS "+B+" (day TEXT PRIMARY KEY, pages INTEGER NOT NULL DEFAULT 0)").run()
    state=await getState(g)
  }
  if(state && state.budget_writes===undefined){
    await g.db.prepare("CREATE TABLE IF NOT EXISTS "+B+" (day TEXT PRIMARY KEY, pages INTEGER NOT NULL DEFAULT 0, write_units INTEGER NOT NULL DEFAULT 0)").run()
    const cols=await rows(g.db,"PRAGMA table_info("+B+")")
    if(!cols.some(x=>x.name==="write_units"))try{await g.db.prepare("ALTER TABLE "+B+" ADD COLUMN write_units INTEGER NOT NULL DEFAULT 0").run()}catch(e:any){if(!/duplicate column/i.test(String(e?.message||e)))throw e}
    await g.db.prepare("UPDATE "+B+" SET write_units=pages*650 WHERE write_units=0 AND pages>0").run()
    state=await getState(g)
  }
  if(!state){
    await g.db.batch([
      query(g.db,"INSERT OR IGNORE INTO "+S+"(scope) VALUES(?)",g.scope),
      query(g.db,"INSERT OR IGNORE INTO "+Q+"(scope,epoch,fid,path,depth) SELECT scope,epoch,'0',?,0 FROM "+S+" WHERE scope=? AND pages=0",GALLERY_ROOT,g.scope)
    ])
    state=await getState(g)
  }
  // Non-destructive online migration. Q first, S last; if interrupted,
  // missing state columns cause the next tick to resume the migration.
  if(stateLaneColumns.some(col=>state?.[col.split(" ")[0]]===undefined)){
    const additions:[string,string[]][]=[[Q,["recent_due INTEGER NOT NULL DEFAULT 0"]],[S,stateLaneColumns]]
    for(const [table,cols] of additions)await addColumns(g.db,table,cols)
    state=await getState(g)
  }
  // Bounded task selection and incremental stats: the queue indexes first, the
  // dirty-month column last as the marker, so an interrupted upgrade resumes.
  // "*" makes the first stats refresh after the upgrade a complete recount.
  // private_gallery_date (scope,epoch,day,fid) served no query the stream and
  // shuffle indexes do not, yet every weekly re-stamp of a photo rewrote it:
  // dropping it is free in D1 and cuts that write from 3 rows to 2.
  if(state&&state.stats_dirty===undefined){
    await g.db.batch(["DROP INDEX IF EXISTS private_gallery_date",...galleryQueueIndexes].map(sql=>g.db.prepare(sql)))
    await addColumns(g.db,S,["stats_dirty TEXT NOT NULL DEFAULT '*'"])
    state=await getState(g)
  }
  if(state&&!state.done&&Number(state.pages)===0&&!(await first(g.db,"SELECT 1 FROM "+Q+" WHERE scope=? AND epoch=? AND fid='0'",g.scope,state.epoch)))await query(g.db,"INSERT OR IGNORE INTO "+Q+"(scope,epoch,fid,path,depth) VALUES(?,?,'0',?,0)",g.scope,state.epoch,GALLERY_ROOT).run()
  return state
}
function publicState(s:any) {
  const used=Number(s.budget_writes??(s.day===utcDay()?Number(s.day_pages)*650:0))
  const remaining=Math.max(0,Math.floor((DAILY_WRITE_BUDGET-used)/PAGE_WRITE_RESERVE))
  return {pages:Number(s.pages),done:!!s.done,remaining_today:remaining,estimated_writes:used,write_budget:DAILY_WRITE_BUDGET,limited:remaining===0,error:String(s.error||""),completed_at:Number(s.completed_at||0),recent_at:Number(s.recent_at||0),recent_pages:Number(s.recent_pages||0),last_full_epoch:Number(s.completed_at||0)>0?(s.done?Number(s.epoch):Number(s.epoch)-1):0,last_full_pages:Number(s.last_full_pages||0),last_full_dirs:Number(s.last_full_dirs||0),full_budget:FULL_WRITE_LIMIT,full_limited:used>FULL_WRITE_LIMIT-PAGE_WRITE_RESERVE,refresh_due:!!s.done&&remaining>0&&Date.now()-Number(s.completed_at||0)>=AUTO_REFRESH_MS,epoch:Number(s.epoch),revision:Number(s.revision||0),syncing:Number(s.epoch)>1&&!s.done}
}
galleryMemoryRouter.use("*",async(c,next)=>{c.header("Cache-Control","no-store, private");c.header("Referrer-Policy","no-referrer");await next()})
// D1 single-writer lease is acquired before the network call. Every mutation is guarded
// by scope + current lease. A failed/restarted request can resume at the same page.
const guard="EXISTS (SELECT 1 FROM "+S+" WHERE scope=? AND lease=?)"
function bulk(db:any,table:string,cols:string[],values:any[][],tail:string,scope:string,lease:string) {
  const out:any[]=[]
  const n=Math.max(1,Math.floor(96/cols.length))
  for(let start=0;start<values.length;start+=n){
    const chunk=values.slice(start,start+n)
    const sql="WITH v("+cols.join(",")+") AS (VALUES "+chunk.map(()=> "("+cols.map(()=>"?").join(",")+")").join(",")+") INSERT INTO "+table+"("+cols.join(",")+") SELECT "+cols.join(",")+" FROM v WHERE "+guard+" "+tail
    out.push(query(db,sql,...chunk.flat(),scope,lease))
  }
  return out
}
// Full scan is resumable. Independently, even during the FIRST full pass,
// visit due folders newest first and stop at a page with no changes.
// A periodic complete pass is the correctness fallback for stale timestamps,
// deletions, moves and changes that did not propagate to ancestor folders.
async function beginFull(g:GalleryCtx,s:any) {
  if(!s.done||publicState(s).remaining_today<=0)return s
  await g.db.batch([
    query(g.db,"UPDATE "+S+" SET epoch=epoch+1,pages=0,done=0,error='',lease='',lease_until=0 WHERE scope=? AND epoch=? AND done=1 AND (lease='' OR lease_until<?)",g.scope,s.epoch,Date.now()),
    query(g.db,"INSERT OR IGNORE INTO "+Q+"(scope,epoch,fid,path,depth) SELECT scope,epoch,'0',?,0 FROM "+S+" WHERE scope=? AND pages=0 AND done=0",GALLERY_ROOT,g.scope)
  ])
  return await getState(g)
}
// pick: "all" (manual refresh) chooses among every recent class; the cron uses
// "hot" (hot folders and root only, never the full lane) and "rotation" (every
// other folder, or the full lane).
export type GalleryPick="all"|"hot"|"rotation"
async function scanStep(g:GalleryCtx,preferRecent=false,manual=false,pick:GalleryPick="all") {
  let s=await ensure(g)
  if(publicState(s).limited)return {...publicState(s),worked:false}
  const now=Date.now(),day=utcDay(),lease=crypto.randomUUID()
  if(s.lease&&Number(s.lease_until)>now)return {...publicState(s),worked:false,busy:true}
  // Start the next complete reconciliation only on a full-work slot.
  // The cron's rotation/full page leaves the hot checks' share untouched.
  const reserveHot=pick==="rotation",used=Number(s.budget_writes||0)
  if(reserveHot&&used>galleryLaneCeiling(true,now,true))return {...publicState(s),worked:false}
  if(publicState(s).refresh_due&&!preferRecent&&used<=galleryLaneCeiling(false,now,reserveHot))s=await beginFull(g,s)
  if(s.lease&&Number(s.lease_until)>now)return {...publicState(s),worked:false,busy:true}
  const fullAllowed=!s.done&&Number(s.budget_writes||0)<=galleryLaneCeiling(false,now,reserveHot)
  const manualFull=manual&&!preferRecent
  if(manualFull&&!fullAllowed)return {...publicState(s),worked:false}
  const hotOnly=pick==="hot"
  let recent=hotOnly||!!s.done||preferRecent||!fullAllowed||(!manualFull&&!Number(s.recent_at||0))
  const visible=visibleEpoch(s),epoch=Number(s.epoch)
  const recentTask=()=>hotOnly?first(g.db,galleryHotTaskSql,...galleryHotTaskArgs(g.scope,visible,epoch,now))
    :pick==="rotation"?first(g.db,galleryRotationTaskSql,...galleryRotationTaskArgs(g.scope,visible,epoch,now))
    :first(g.db,galleryRecentTaskSql,...galleryRecentTaskArgs(g.scope,visible,epoch,now,manual&&preferRecent))
  const fullTask=()=>first(g.db,galleryFullTaskSql,g.scope,s.epoch,now)
  let task=recent?await recentTask():await fullTask()
  // Keep both lanes making progress; an explicit recent refresh never advances
  // the historical cursor instead. A capped full lane may still do recent work.
  if(!hotOnly){
    if(!task&&recent&&fullAllowed&&!(manual&&preferRecent)){recent=false;task=await fullTask()}
    if(!task&&!recent&&!manualFull){recent=true;task=await recentTask()}
  }
  // A folder an exclude rule now covers is dropped with its subtree instead of
  // claimed (the background sweep removes the rest of what it covers).
  for(let n=0;task&&g.ignored(task.path)&&task.fid!=="0"&&n<8;n++){
    await query(g.db,galleryDropFolderSql,g.scope,task.path,task.path+"/",task.path+"0").run()
    task=recent?await recentTask():await fullTask()
  }
  if(!task||g.ignored(task.path)){
    if(!hotOnly&&!s.done&&(await query(g.db,galleryFinishFullSql,now,g.scope,s.epoch,now).run())?.meta?.changes)s=await getState(g)
    return {...publicState(s),worked:false}
  }
  // Installations from before per-folder backoff gain the counter on first use.
  if(task.failures===undefined){await addColumns(g.db,Q,["failures INTEGER NOT NULL DEFAULT 0"]);task={...task,failures:0}}
  const failures=Number(task.failures||0)+1,retryCol=recent?"recent_due":"next_check"
  // Atomic global budget and per-scope lease: changing mount/owner cannot reset the cap.
  const claims=await g.db.batch([
    query(g.db,"INSERT OR IGNORE INTO "+B+"(day,pages,write_units) SELECT ?,COALESCE(SUM(day_pages),0),650*COALESCE(SUM(day_pages),0) FROM "+S+" WHERE day=?",day,day),
    query(g.db,"UPDATE "+S+" SET lease=?,lease_until=?,day_pages=CASE WHEN day=? THEN day_pages+1 ELSE 1 END,day=?,error='' WHERE scope=? AND epoch=? AND done=? AND (lease='' OR lease_until<?) AND (SELECT write_units FROM "+B+" WHERE day=?)<=? AND "+galleryLaneTaskCas,lease,now+LEASE_MS,day,day,g.scope,s.epoch,Number(s.done),now,day,galleryLaneCeiling(recent,now,reserveHot),g.scope,s.epoch,task.fid,task.path,Number(task.done),Number(task.page),Number(task.recent_page),Number(task.next_check),Number(task.recent_due),Number(task.checked_at)),
    query(g.db,"UPDATE "+B+" SET pages=pages+1,write_units=write_units+? WHERE day=? AND "+guard,PAGE_WRITE_RESERVE,day,g.scope,lease),
    // The attempt counts as failed until its page commits, so an invocation that
    // dies mid-step (CPU limit, eviction) also backs this folder off.
    query(g.db,"UPDATE "+Q+" SET failures=failures+1,"+retryCol+"=? WHERE scope=? AND epoch=? AND fid=? AND "+guard,now+galleryRetryDelay(failures,recent),g.scope,s.epoch,task.fid,g.scope,lease)
  ])
  if(!claims[1]?.meta?.changes){
    const state=publicState(await getState(g))
    return {...state,worked:false,busy:!state.limited}
  }
  // Settle the reservation against D1's own row counts (+2: this update and one
  // spare). If accounting is unavailable, or an invocation dies first, the
  // conservative reservation stays.
  const settle=async(done:any[])=>{
    const n=done.map((r:any)=>r?.meta?.rows_written)
    if(!n.every((x:any)=>typeof x==="number"&&Number.isFinite(x)&&x>=0))return
    await query(g.db,"UPDATE "+B+" SET write_units=MAX(0,write_units+?) WHERE day=?",n.reduce((a:number,x:number)=>a+x,0)+2-PAGE_WRITE_RESERVE,day).run().catch(()=>{})
  }
  let driver:any,stage:"setup"|"list"|"index"|"write"="setup"
  try{
    if(!safeFid(task.fid)||!g.allowed(task.path))throw new Error("INDEX_SCOPE")
    driver=await getDriver(g.storage.driver,g.storage)
    if(!(driver instanceof DriverQuarkUcTv))throw new Error("INDEX_DRIVER")
    const page=Number(recent?task.recent_page:task.page)
    stage="list"
    const result=await driver.getIndexPage(task.fid,page,recent)
    stage="index"
    const fids=result.files.map(f=>f.fid).filter(safeFid)
    const old=new Map<string,any>()
    // D1 bound parameters <100; two indexed lookups for a full 100-record page.
    for(let i=0;i<fids.length;i+=90){const ids=fids.slice(i,i+90);for(const x of await rows(g.db,"SELECT fid,epoch,full_path,folder,name,kind,day,date_source,size,tag,source_updated,thumb_checked,duration_seconds,CASE WHEN thumb_enc<>'' THEN 1 ELSE 0 END AS has_thumb FROM "+I+" WHERE scope=? AND fid IN ("+ids.map(()=>"?").join(",")+")",g.scope,...ids))old.set(x.fid,x)}
    const key=await deriveConfigEncryptionKey("private-gallery-v1:"+g.secret)
    const children:any[][]=[],media:any[][]=[],unchanged:string[]=[],marks=new Set<string>(),visible=visibleEpoch(s)
    let changes=0,newFolders=0
    const found=await Promise.all(result.files.map(async(f:any)=>{
      if(!safeName(f.filename)||!safeFid(f.fid))return null
      const path=task.path+"/"+f.filename
      if(!g.allowed(path))return null
      if(Number(f.isdir)===1)return {dir:[g.scope,s.epoch,f.fid,path,Number(task.depth)+1]}
      const kind=mediaKind(f.filename);if(!kind)return null
      const prev=old.get(f.fid),date=mediaDate(f,task.path),tag=mediaTags(f)[0]||"",thumb=safeThumb(f.thumbnail_url),sz=Math.max(0,Math.floor(Number(f.size)||0))
      const updated=String(f.updated_at??"")+":"+String(f.created_at??"")
      const duration=kind==="video"?(mediaDurationSeconds(f)||Number(prev?.duration_seconds)||0):0
      const same=!!prev&&prev.full_path===path&&prev.kind===kind&&prev.day===date.day&&prev.date_source===date.date_source&&Number(prev.size)===sz&&prev.tag===tag&&prev.source_updated===updated&&Number(prev.duration_seconds||0)===duration
      const refreshThumb=!prev||!same||(!prev.has_thumb&&!!thumb)||(!!thumb&&now-Number(prev.thumb_checked||0)>=THUMB_REFRESH_MS)
      if(same&&!refreshThumb)return {same:f.fid,epoch:Number(prev.epoch),day:String(prev.day)}
      // New and refreshed rows use the compact form; thumbnails are re-encrypted
      // weekly (THUMB_REFRESH_MS), so older hex rows convert without extra writes.
      const encrypted=thumb?await encryptCompactValue(thumb,key):""
      return {changed:!same,months:galleryStatsMonths(prev,date.day,kind,tag,visible),media:[g.scope,s.epoch,f.fid,path,task.path,f.filename,kind,date.day,date.date_source,sz,tag,encrypted,stableHash(f.fid),updated,now,duration]}
    }))
    const dirs=found.filter(x=>x?.dir).map(x=>x!.dir!)
    if(recent&&dirs.length){
      const ids=dirs.map(x=>String(x[2]))
      for(let i=0;i<ids.length;i+=90){const part=ids.slice(i,i+90);const known=await rows(g.db,"SELECT fid,path FROM "+Q+" WHERE scope=? AND epoch=? AND fid IN ("+part.map(()=>"?").join(",")+")",g.scope,s.epoch,...part);newFolders+=part.length-known.length;const map=new Map(known.map(x=>[x.fid,x.path]));newFolders+=dirs.filter(x=>part.includes(String(x[2]))&&map.has(x[2])&&map.get(x[2])!==x[3]).length}
    }
    for(const v of found){if(v?.dir&&Number(task.depth)<24)children.push(recent?[...v.dir,s.done?1:0,-1]:v.dir);if(v?.media){media.push(v.media);if(v.changed)changes++;for(const m of v.months)marks.add(m)}if(v?.same&&v.epoch!==Number(s.epoch)){unchanged.push(v.same);if(recent)changes++;if(Number(v.epoch)<visible)marks.add(String(v.day).slice(0,7))}}
    const dirty=marks.size?","+[...marks].join(","):""
    // A recent first page with no changed items is the stopping boundary, not
    // proof of completeness: the weekly full pass still checks older pages.
    const finished=result.done||(recent&&changes===0&&newFolders===0)
    const due=now+(Number(task.priority)===0?GALLERY_HOT_RECHECK_MS:task.fid==="0"?GALLERY_ROOT_RECHECK_MS:changes||newFolders?6*HOUR:72*HOUR)
    const batch=[
      ...bulk(g.db,Q,recent?["scope","epoch","fid","path","depth","done","recent_due"]:["scope","epoch","fid","path","depth"],children,"ON CONFLICT(scope,epoch,fid) DO UPDATE SET path=excluded.path,depth=excluded.depth,page=0,done="+(s.done?1:0)+",next_check=0,recent_page=0,recent_due=-1,checked_at=0,failures=0 WHERE "+Q+".path<>excluded.path",g.scope,lease),
      ...bulk(g.db,I,["scope","epoch","fid","full_path","folder","name","kind","day","date_source","size","tag","thumb_enc","shuffle","source_updated","thumb_checked","duration_seconds"],media,"ON CONFLICT(scope,fid) DO UPDATE SET epoch=excluded.epoch,full_path=excluded.full_path,folder=excluded.folder,name=excluded.name,kind=excluded.kind,day=excluded.day,date_source=excluded.date_source,size=excluded.size,tag=excluded.tag,thumb_enc=CASE WHEN excluded.thumb_enc='' AND "+I+".full_path=excluded.full_path THEN "+I+".thumb_enc ELSE excluded.thumb_enc END,shuffle=excluded.shuffle,source_updated=excluded.source_updated,thumb_checked=excluded.thumb_checked,duration_seconds=excluded.duration_seconds",g.scope,lease),
    ]
    // Full reconciliation needs only a seen-generation marker for unchanged
    // files; incremental scans do not write those media records at all.
    for(let i=0;i<unchanged.length;i+=85){const ids=unchanged.slice(i,i+85);batch.push(query(g.db,"UPDATE "+I+" SET epoch=? WHERE scope=? AND fid IN ("+ids.map(()=>"?").join(",")+") AND "+guard,s.epoch,g.scope,...ids,g.scope,lease))}
    if(recent){
      batch.push(query(g.db,"UPDATE "+Q+" SET recent_page=?,recent_due=?,checked_at=?,failures=0,next_check=0,done=CASE WHEN done=2 THEN ? ELSE done END WHERE scope=? AND epoch=? AND fid=? AND "+guard,finished?0:page+1,finished?due:0,finished?now:Number(task.checked_at||0),s.done?1:0,g.scope,s.epoch,task.fid,g.scope,lease))
      batch.push(query(g.db,"UPDATE "+S+" SET revision=revision+?,recent_pages=recent_pages+1,recent_at=?,lease='',lease_until=0,error='',"+appendDirty+" WHERE scope=? AND lease=?",media.length||unchanged.length||newFolders?1:0,now,dirty,dirty,g.scope,lease))
    }else{
      batch.push(query(g.db,"UPDATE "+Q+" SET page=?,done=?,next_check=?,failures=0 WHERE scope=? AND epoch=? AND fid=? AND "+guard,page+1,result.done?1:0,0,g.scope,s.epoch,task.fid,g.scope,lease))
      batch.push(query(g.db,galleryCompleteFullSql,now,dirty,dirty,g.scope,lease))
    }
    stage="write"
    const results=await g.db.batch(batch)
    await settle([...claims,...results])
    const committed=!!results[results.length-1]?.meta?.changes
    return {...publicState(await getState(g)),worked:committed,found:committed?changes:0,indexed:committed?media.length+unchanged.length:0,recent}
  }catch(e){
    // Both cursors are preserved and the claim has already backed this folder
    // off, so it does not hold up unrelated work. A hard quota failure cannot
    // always persist anything; the lease expires and the next allowed tick
    // resumes from the committed cursor.
    const code=galleryErrorCode(e),release:any[]=[]
    // Not this folder's fault: take the strike back and wait for tomorrow's quota.
    if(code==="DB_LIMIT")release.push(query(g.db,"UPDATE "+Q+" SET failures=MAX(0,failures-1),"+retryCol+"=? WHERE scope=? AND epoch=? AND fid=? AND "+guard,Date.parse(day+"T00:00:00Z")+24*HOUR+5*60000,g.scope,s.epoch,task.fid,g.scope,lease))
    // Park only on evidence that this folder, not the account or the upstream,
    // is the problem: a folder now outside the allowed scope, or one whose
    // listing keeps failing while the root still lists. An expired token or an
    // outage fails the root too, so it can never complete a pass this way.
    let park=false
    if(!recent&&code!=="DB_LIMIT"&&task.fid!=="0"){
      if((e as any)?.message==="INDEX_SCOPE")park=true
      else if(stage==="list"&&failures>=PARK_AFTER)park=await driver.getIndexPage("0",0,false).then(()=>true,()=>false)
    }
    if(park)release.push(
      query(g.db,"UPDATE "+Q+" SET done=2 WHERE scope=? AND epoch=? AND fid=? AND done=0 AND "+guard,g.scope,s.epoch,task.fid,g.scope,lease),
      query(g.db,galleryParkFullSql,Date.now(),code,g.scope,lease))
    else release.push(query(g.db,"UPDATE "+S+" SET lease='',lease_until=0,error=? WHERE scope=? AND lease=?",code,g.scope,lease))
    const released=await g.db.batch(release).catch(()=>null)
    // Nothing past the claim was written: hand back the unused reservation.
    if(released&&stage!=="write")await settle([...claims,...released])
    console.warn("[GalleryScan] "+code+(park?" PARKED":""))
    throw e
  }
}
galleryMemoryRouter.post("/step",async(c)=>{
  const g=await context(c);if(!g)return fail(c,"此相册索引仅支持已授权的私人夸克 TV 根目录。",403)
  const body=await c.req.json().catch(()=>({}))
  try{return ok(c,await scanStep(g,body.mode!=="full",true))}catch(e){return galleryFailure(c,e,"索引暂时中断，进度已保留。")}
})
galleryMemoryRouter.post("/rescan",async(c)=>{
  const g=await context(c);if(!g)return fail(c,"无权操作相册索引。",403)
  // A manual refresh triggers one incremental page even during the first
  // scan, without resetting the current generation or historical cursor.
  try{return ok(c,await scanStep(g,true,true))}catch(e){return galleryFailure(c,e,"同步暂时中断，下次继续。")}
})
// The cron handler never accepts an HTTP credential or user-selected path.
// Only the existing root administrator of this private installation is eligible.
export function shouldRunGalleryCron(scheduledTime:number){
  return new Date(scheduledTime).getUTCMinutes()%5===0
}
export async function runGalleryCron(env:any,scheduledTime:number) {
  if(!shouldRunGalleryCron(scheduledTime)||!env?.DB)return
  const regular=new Date(scheduledTime).getUTCMinutes()%30===0,recentSlot=galleryPrefersRecent(scheduledTime)
  const config=await getDb(env)
  const owner=(config.users||[]).find((u:any)=>Number(u.id)===1&&u.role===2&&!u.disabled&&norm(u.base_path)==="/")
  if(!owner)return
  const g=await contextForOwner(env,owner)
  if(!g)return
  // Pin an existing installation while its current credentials are still valid.
  // While not yet pinned, retry at each scheduled active tick (the first
  // successful pin makes all subsequent gallery identity checks D1-only).
  if(!g.binding){
    try{
      const driver=await getDriver(g.storage.driver,g.storage)
      if(driver instanceof DriverQuarkUcTv){
        const accountHash=await driver.verifyAccountIdentity()
        if(accountHash)await pinGalleryMountIdentity(g.db,g.storage,accountHash)
        else console.warn("[GalleryIdentity] ACCOUNT_ID_UNAVAILABLE")
      }
    }catch{console.warn("[GalleryIdentity] PIN_RETRY")}
  }
  const logPage=(r:any,lane?:string)=>{if(r?.worked&&"recent" in r)console.log("[GalleryCron] indexed page",{lane:lane||(r.recent?"recent":"full"),pages:r.pages,recent_pages:r.recent_pages,found:r.found||0,done:r.done})}
  // 1. Hot folders and the root, each re-checked once due. A check that finds
  // nothing costs one listing and a few writes; one that indexes anything is
  // this tick's page, so one invocation never indexes more than one page.
  let indexed=false
  for(let i=0;i<GALLERY_HOT_PER_TICK&&!indexed;i++){
    let r:any
    // An upstream failure has already backed that folder off; the other work
    // below still runs. A D1 quota failure stops the tick.
    try{r=await scanStep(g,true,false,"hot")}catch(e){if(galleryErrorCode(e)==="DB_LIMIT")throw e;break}
    if(!r.worked)break
    logPage(r,"hot")
    indexed=Number(r.indexed||0)>0
  }
  // 2. One page of other work: the full pass on its slots while it runs, else
  // the other folders, newly discovered ones first.
  if(!indexed)logPage(await scanStep(g,recentSlot,false,"rotation"))
  // Stats are generated only by scheduled work, never by a page view.
  if(regular)await refreshGalleryStats(g)
  // After this invocation's scan steps, so they never overlap its read-then-write.
  await sweepGalleryExcludes(g)
  await collectGalleryGarbage(g)
}
async function serialize(c:any,g:GalleryCtx,items:IndexedMedia[],epoch?:number) {
  const visible=items.filter(f=>g.allowed(f.full_path))
  const stills=visible.filter(f=>f.kind==="image"&&f.day!=="0000-00-00"&&liveStillStem(f.name))
  const live=new Set<string>()
  if(typeof epoch==="number"){
    // The stills are already in memory. Only seek possible MOVs by the partial
    // index, and stop after two matches. No outer scan of the media table.
    for(let i=0;i<stills.length;i+=20){
      const part=stills.slice(i,i+20)
      try{for(const f of await rows(g.db,galleryLiveLookupSql(part.length),...part.flatMap(s=>[s.fid,s.folder,liveStillStem(s.name)+".mov",s.day]),g.scope,epoch))live.add(f.fid)}
      catch(e){if(galleryErrorCode(e)==="DB_LIMIT")break}
    }
  }
  const key=await deriveConfigEncryptionKey("private-gallery-v1:"+g.secret)
  return Promise.all(visible.map(async f=>({
    id:f.fid, name:f.name, full_path:f.full_path, folder:f.folder, kind:f.kind, size:f.size,
    day:f.day,date_source:f.date_source,tag:f.tag,is_dir:false,live:live.has(f.fid),duration:Number(f.duration_seconds||0),
    thumb:f.thumb_enc?await decryptCompactValue(f.thumb_enc,key).then(safeThumb).catch(()=>""):"",
    // Obtain short-lived links only for selected files through the authenticated media-link API.
    sign:"",
  })))
}
// Reuse the existing (scope,epoch,shuffle,fid) index with equality on epoch.
// During reconciliation there are at most two visible generations.
async function sampleShuffle(g:GalleryCtx,s:any,cols:string,pivot:number,after:boolean,limit:number){
  const epochs=Array.from(new Set([visibleEpoch(s),Number(s.epoch)]))
  const samples=await Promise.all(epochs.map(epoch=>rows(g.db,"SELECT "+cols+" FROM "+I+" INDEXED BY private_gallery_shuffle WHERE scope=? AND epoch=? AND shuffle"+(after?">=":"<")+"? ORDER BY shuffle,fid LIMIT "+limit,g.scope,epoch,pivot)))
  return samples.flat().sort((a,b)=>Number(a.shuffle)-Number(b.shuffle)||(a.fid<b.fid?-1:a.fid>b.fid?1:0)).slice(0,limit)
}
type GalleryStats={signature:string;updated_at:number;payload:string}
async function readGalleryStats(g:GalleryCtx):Promise<GalleryStats|null>{
  try{return await first(g.db,"SELECT signature,updated_at,payload FROM "+A+" WHERE scope=?",g.scope)||null}
  catch(e){if(missingTable(e))return null;throw e}
}
// The stats row is exactly as read, or still absent. updated_at strictly
// increases on every write, so (signature, updated_at) is a version.
const statsUnchanged="(SELECT signature FROM "+A+" WHERE scope=?) IS ? AND (SELECT updated_at FROM "+A+" WHERE scope=?) IS ?"
const statsGroups=(where:string)=>"SELECT substr(i.day,1,7) AS month,i.kind AS kind,COUNT(*) AS n,COALESCE(SUM(CASE WHEN i.tag<>'' THEN 1 ELSE 0 END),0) AS tagged FROM "+where+" GROUP BY month,i.kind"
// Full recount. Parameters: scope, signature, updated_at, scope, visible epoch,
// then the version read (scope, signature, scope, updated_at; null if absent).
export const galleryStatsRefreshSql="INSERT INTO "+A+"(scope,signature,updated_at,payload) SELECT ?,?,?,COALESCE((SELECT json_group_array(json_object('month',month,'kind',kind,'n',n,'tagged',tagged)) FROM ("+statsGroups(I+" i WHERE i.scope=? AND i.epoch>=?")+" ORDER BY month DESC)),'[]') WHERE "+statsUnchanged+" ON CONFLICT(scope) DO UPDATE SET signature=excluded.signature,updated_at=excluded.updated_at,payload=excluded.payload"
// Recount of the given months only: one bounded range of the stream index per
// month (days are YYYY-MM-DD, so "YYYY-MM-00".."YYYY-MM-99" is exactly a month).
export function galleryStatsMonthsSql(n:number){
  if(!Number.isInteger(n)||n<1||n>STATS_MONTHS_MAX)throw Error("GALLERY_STATS_MONTHS")
  return "WITH m(lo,hi) AS (VALUES "+valuesSql(n,2)+") "+statsGroups("m CROSS JOIN "+I+" i INDEXED BY private_gallery_stream WHERE i.scope=? AND i.day BETWEEN m.lo AND m.hi AND +i.epoch>=?")
}
export const galleryStatsMergeSql="UPDATE "+A+" SET signature=?,updated_at=?,payload=? WHERE scope=? AND signature=? AND updated_at=?"
// Removes exactly the dirty entries this refresh read; months appended since
// stay for the next one. First in the refresh batch, with the same version
// check as the write after it, so the two take effect together or not at all.
export const galleryStatsClearSql="UPDATE "+S+" SET stats_dirty=substr(stats_dirty,length(?)+1) WHERE scope=? AND substr(stats_dirty,1,length(?))=? AND "+statsUnchanged
// Months whose totals an upsert of this row can change: its new month and, if
// the old row was visible, its old one. None when month, kind and tagged-ness
// are all unchanged on an already visible row.
export function galleryStatsMonths(prev:any,day:string,kind:string,tag:string,visible:number):string[]{
  const month=String(day).slice(0,7)
  if(!prev||!(Number(prev.epoch)>=visible))return [month]
  const was=String(prev.day).slice(0,7)
  if(was===month&&prev.kind===kind&&(String(prev.tag||"")!=="")===(tag!==""))return []
  return was===month?[month]:[month,was]
}
export function mergeGalleryStats(previous:any[],months:string[],fresh:any[]){
  const dirty=new Set(months),row=(m:any)=>({month:String(m.month),kind:String(m.kind),n:Number(m.n),tagged:Number(m.tagged)})
  return previous.filter(m=>!dirty.has(String(m.month))).map(row).concat(fresh.map(row))
    .sort((a,b)=>a.month<b.month?1:a.month>b.month?-1:a.kind<b.kind?-1:a.kind>b.kind?1:0)
}
// State and stats row in ONE read, so the dirty list, the signature and the
// version checked at publish time all describe the same moment.
const statsSnapshotSql="SELECT s.*,a.signature AS stats_signature,a.updated_at AS stats_updated_at,a.payload AS stats_payload FROM "+S+" s LEFT JOIN "+A+" a ON a.scope=s.scope WHERE s.scope=?"
// Visible epoch a stored signature (epoch:pages:done:revision) was taken at.
const signatureBasis=(signature:string)=>{const [epoch,,done]=String(signature).split(":");return visibleEpoch({epoch:Number(epoch),done:Number(done)})}
// Each refresh writes only if the stats row is still the version it read, so
// concurrent ticks cannot both publish, and the dirty months are cleared in
// the same batch. Months dirtied since the last refresh are recounted alone
// while the visible epoch is unchanged; a new epoch, an unknown dirty list or
// a recount touching most of the library falls back to the full GROUP BY,
// still at most once per STATS_INTERVAL.
export async function refreshGalleryStats(g:Pick<GalleryCtx,"db"|"scope">){
  let s:any
  try{s=await first(g.db,statsSnapshotSql,g.scope)}
  catch(e){if(!missingTable(e))throw e;await g.db.prepare(statsSchema).run();s=await first(g.db,statsSnapshotSql,g.scope)}
  if(!s)return
  const now=Date.now(),signature=[s.epoch,s.pages,s.done,s.revision].join(":"),visible=visibleEpoch(s)
  const previous:GalleryStats|null=s.stats_signature==null?null:{signature:String(s.stats_signature),updated_at:Number(s.stats_updated_at),payload:String(s.stats_payload)}
  if(previous&&previous.signature===signature)return
  // Undefined only before the column exists: nothing to clear then either.
  const dirty:string|undefined=typeof s.stats_dirty==="string"?s.stats_dirty:undefined
  const months=[...new Set(String(dirty||"").split(",").filter(Boolean))]
  let old:any[]|null=null
  try{const v=JSON.parse(previous?.payload||"");if(Array.isArray(v))old=v}catch{}
  let partial=!!old&&!!previous&&dirty!==undefined&&!dirty.startsWith("*")&&months.length<=STATS_MONTHS_MAX&&months.every(m=>/^\d{4}-\d{2}$/.test(m))&&signatureBasis(previous.signature)===visible
  if(partial){
    const count=(list:any[])=>list.reduce((n,m)=>n+Number(m.n||0),0)
    partial=count(old!.filter(m=>months.includes(String(m.month))))*2<=count(old!)
  }
  if(!partial&&previous&&now-Number(previous.updated_at)<STATS_INTERVAL)return
  const prevSig=previous?String(previous.signature):null,prevAt=previous?Number(previous.updated_at):null
  const at=Math.max(now,(prevAt??0)+1),version=[g.scope,prevSig,g.scope,prevAt]
  const batch=dirty?[query(g.db,galleryStatsClearSql,dirty,g.scope,dirty,dirty,...version)]:[]
  let read=0
  if(partial){
    const fresh=months.length?await query(g.db,galleryStatsMonthsSql(months.length),...months.flatMap(m=>[m+"-00",m+"-99"]),g.scope,visible).all():null
    read=Number(fresh?.meta?.rows_read||0)
    batch.push(query(g.db,galleryStatsMergeSql,signature,at,JSON.stringify(mergeGalleryStats(old!,months,fresh?.results||[])),g.scope,prevSig,prevAt))
  }else batch.push(query(g.db,galleryStatsRefreshSql,g.scope,signature,at,g.scope,visible,...version))
  const results=await g.db.batch(batch),meta=results[results.length-1]?.meta
  console.log("[GalleryStats] refreshed",{mode:partial?"months":"full",months:months.length,rows_read:read+Number(meta?.rows_read||0),rows_written:results.reduce((n:number,r:any)=>n+Number(r?.meta?.rows_written||0),0),published:!!meta?.changes})
}
function decodeStats(s:GalleryStats|null):any[]{
  try{const value=JSON.parse(s?.payload||"[]");return Array.isArray(value)?value:[]}catch{return []}
}
async function reserveHeavyRead(g:GalleryCtx){
  const snapshot=await readGalleryStats(g),count=decodeStats(snapshot).reduce((n,m)=>n+Number(m.n||0),0)
  const reserve=Math.max(60000,Math.ceil(count*6)),day=utcDay()
  if(reserve>HEAVY_READ_BUDGET)return null
  const sql="INSERT INTO "+R+"(day,units) VALUES(?,?) ON CONFLICT(day) DO UPDATE SET units=units+excluded.units WHERE units+excluded.units<=?"
  let result:any
  try{result=await query(g.db,sql,day,reserve,HEAVY_READ_BUDGET).run()}
  catch(e){if(!missingTable(e))throw e;await g.db.prepare(readBudgetSchema).run();result=await query(g.db,sql,day,reserve,HEAVY_READ_BUDGET).run()}
  return result?.meta?.changes?{day,reserve}:null
}
async function reconcileHeavyRead(g:GalleryCtx,claim:{day:string;reserve:number},actual:number){
  await query(g.db,"UPDATE "+R+" SET units=MAX(0,units+?) WHERE day=?",actual-claim.reserve,claim.day).run().catch(()=>{})
}
// The stream index serves a single ordered date range; never rely on planner
// selection when epoch and date indexes compete.
export function galleryRecentSql(cols:string){return "SELECT "+cols+" FROM "+I+" INDEXED BY private_gallery_stream WHERE scope=? AND +epoch>=? ORDER BY day DESC,fid ASC LIMIT 64"}
galleryMemoryRouter.get("/feed",async(c)=>{
  try{
    const g=await context(c);if(!g)return fail(c,"此相册索引仅支持已授权的私人夸克 TV 根目录。",403)
    const s=await getState(g)
    if(!s)return ok(c,{pages:0,done:false,remaining_today:0,total:0,tagged:0,months:[],cards:[],epoch:1,revision:0})
    const day=String(c.req.query("day")||"").match(/^(19|20)\d{2}-\d{2}-\d{2}$/)?.[0]||utcDay()
    const nonce=String(c.req.query("seed")||"0").slice(0,32),seed=day+":"+nonce
    const pivot=stableHash(seed)
    const year=Number(day.slice(0,4)),ann=[1,2,3,4,5].map(i=>String(year-i)+day.slice(4))
    const minEpoch=visibleEpoch(s)
    const groupCols="fid,folder,day,kind,tag,shuffle,CASE WHEN thumb_enc<>'' THEN '1' ELSE '' END AS thumb_enc"
    const [recent,after,before,anniversaryParts,snapshot,progress]=await Promise.all([
      rows(g.db,galleryRecentSql(groupCols),g.scope,minEpoch),
      sampleShuffle(g,s,groupCols,pivot,true,112),
      sampleShuffle(g,s,groupCols,pivot,false,64),
      Promise.all(ann.map(day=>rows(g.db,"SELECT "+groupCols+" FROM "+I+" INDEXED BY private_gallery_stream WHERE scope=? AND day=? AND +epoch>=? ORDER BY fid ASC LIMIT 32",g.scope,day,minEpoch))),
      readGalleryStats(g),
      first(g.db,galleryProgressSql,g.scope,s.epoch)
    ])
    const anniversary=anniversaryParts.flat().filter(f=>g.allowed(f.folder)).slice(0,32)
    const statsRevision=snapshot?g.scope.slice(0,16)+":"+snapshot.signature:""
    const months=snapshot&&c.req.query("stats_rev")!==statsRevision?decodeStats(snapshot):null
    const shown=(list:any[])=>list.filter(f=>g.allowed(f.folder)),latest=shown(recent)
    const groups=buildMemoryGroups(latest,shown(after.concat(before)),anniversary,seed)
    // Homepage serializes only one cover per group. Other thumbnails and signed
    // file links are fetched lazily when the virtual memory folder is opened.
    const coverIds=groups.map(group=>group.items[0].fid)
    const covers=coverIds.length?await rowsByFids(g,minEpoch,coverIds):[]
    const coverMap=new Map((await serialize(c,g,covers,minEpoch)).map(f=>[f.id,f]))
    const cards=groups.map(group=>({id:group.id,title:group.title,subtitle:group.subtitle,count:group.items.length,ids:group.items.map(f=>f.fid),cover:coverMap.get(group.items[0].fid)||null}))
    return ok(c,{...publicState(s),directories:Number(progress?.directories||0),directories_done:Number(progress?.directories_done||0),directories_skipped:Number(progress?.directories_skipped||0),recent_checked:Number(progress?.recent_checked||0),latest_day:latest[0]?.day||"",stats_revision:statsRevision,stats_ready:!!snapshot,total:months?months.reduce((n,m)=>n+Number(m.n||0),0):null,tagged:months?months.reduce((n,m)=>n+Number(m.tagged||0),0):null,months:months?months.map(m=>({month:m.month,kind:m.kind,count:Number(m.n)})):null,cards})
  }catch(e){return galleryFailure(c,e,"暂时无法读取相册索引，请稍后重试。")}
})
galleryMemoryRouter.post("/memory-items",async(c)=>{
  try{
    const g=await context(c);if(!g)return fail(c,"无权访问回忆。",403)
    const body=await c.req.json().catch(()=>({}))
    if(!Array.isArray(body.ids)||body.ids.length<1||body.ids.length>32||!body.ids.every(safeFid))return fail(c,"无效的回忆文件列表。")
    const ids=[...new Set<string>(body.ids)],s=await getState(g)
    if(!s)return ok(c,{items:[]})
    const items=await rowsByFids(g,visibleEpoch(s),ids)
    const byId=new Map(items.map(f=>[f.fid,f]))
    return ok(c,{items:await serialize(c,g,ids.map(id=>byId.get(id)).filter(Boolean),visibleEpoch(s))})
  }catch(e){return galleryFailure(c,e,"暂时无法读取回忆，请稍后重试。")}
})
// Limited, authenticated byte transport ONLY for compatible image decoding
// when the original CDN disallows browser CORS. Never buffer or store originals
// on the Worker. The URL is produced by the validated Quark driver, not input.
const MAX_COMPAT_BYTES=32*1024*1024
async function compatImageBytes(c:any,initial:string){
  let url=initial
  const signal=AbortSignal.timeout(45000)
  for(let hop=0;hop<4;hop++){
    const secure=safeThumb(url)
    if(!secure)throw Error("IMAGE_URL")
    assertSafeUrl(secure,"Gallery image byte transport")
    const res=await fetch(secure,{method:"GET",redirect:"manual",cache:"no-store",signal,headers:{Accept:"image/*,application/octet-stream"}})
    if(res.status>=300&&res.status<400){
      const next=res.headers.get("location");await res.body?.cancel().catch(()=>{})
      if(!next)throw Error("IMAGE_REDIRECT")
      url=new URL(next,secure).href;continue
    }
    if(!res.ok||res.status!==200||!res.body){await res.body?.cancel().catch(()=>{});return fail(c,"夸克未返回完整图片，请重试。",502)}
    const length=Number(res.headers.get("content-length")||0)
    if(length>MAX_COMPAT_BYTES||/^text\/html/i.test(res.headers.get("content-type")||"")){await res.body.cancel().catch(()=>{});return fail(c,"图片过大或链接返回非图片内容。",400)}
    let sent=0
    const bounded=res.body.pipeThrough(new TransformStream<Uint8Array,Uint8Array>({transform(chunk,controller){sent+=chunk.byteLength;if(sent>MAX_COMPAT_BYTES)controller.error(Error("IMAGE_SIZE_LIMIT"));else controller.enqueue(chunk)}}))
    return c.body(bounded,200,{"Content-Type":"application/octet-stream","Cache-Control":"no-store, private","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer"})
  }
  return fail(c,"夸克图片链接重定向过多。",502)
}
// Private, authenticated link resolution by indexed FID. No recursive listing,
// no public token endpoint, no media proxy, and no bypass of protected subtrees.
galleryMemoryRouter.post("/media-link",async(c)=>{
  let stage="INDEX_LOOKUP"
  try{
    const g=await context(c);if(!g)return fail(c,"无权读取相册。",403)
    const body=await c.req.json().catch(()=>({}))
    if(!safeFid(body.fid)||typeof body.path!=="string")return fail(c,"无效的媒体标识。")
    if(g.hasProtectedSubtree||!!Number(g.storage.web_proxy)||String(g.storage.webdav_policy||"302_redirect")!=="302_redirect")return fail(c,"此挂载使用原有路径验证。",409)
    const s=await getState(g);if(!s)return fail(c,"媒体索引尚未建立。",404)
    const f=await first(g.db,"SELECT fid,full_path,name,kind,size,duration_seconds FROM "+I+" WHERE scope=? AND fid=? AND +epoch>=?",g.scope,body.fid,visibleEpoch(s))
    if(!f||!g.allowed(f.full_path)||f.full_path!==body.path)return fail(c,"媒体已移动、删除或需要重新同步。",404)
    const bytesMode=body.mode==="image-bytes",streamMode=body.mode==="stream"
    if(bytesMode&&(f.kind!=="image"||!/\.(heic|heif|hif|tiff?)$/i.test(f.name)||Number(f.size)<=0||Number(f.size)>MAX_COMPAT_BYTES))return fail(c,"图片超过本地兼容预览限制或格式不支持。",400)
    if(streamMode&&f.kind!=="video")return fail(c,"仅视频可请求流媒体。",400)
    stage="QUARK_LINK"
    const driver=await getDriver(g.storage.driver,g.storage)
    if(!(driver instanceof DriverQuarkUcTv))return fail(c,"存储配置已变化。",409)
    const url=await driver.getIndexedMediaUrl(f.fid,f.kind==="video"&&Number(f.size)>0,streamMode)
    const secure=safeThumb(url);if(!secure)return fail(c,"夸克未返回可用的 HTTPS 媒体链接。",502)
    assertSafeUrl(secure,"Gallery media link",getTrustedHosts(g.storage.addition,c.env))
    if(bytesMode){stage="IMAGE_BYTES";return await compatImageBytes(c,secure)}
    return ok(c,{url:secure,duration:Number(f.duration_seconds||0)})
  }catch(e:any){
    const raw=String(e?.diagnostic||"")
    const diagnostic=/^[A-Z0-9_]{1,100}$/.test(raw)?raw:stage==="INDEX_LOOKUP"?"INDEX_UNAVAILABLE":"MEDIA_LINK_UNAVAILABLE"
    console.warn("[GalleryMedia] "+diagnostic)
    return fail(c,stage==="INDEX_LOOKUP"?"索引暂时繁忙，请重试 ("+diagnostic+")":"夸克直链暂时不可用，请重试 ("+diagnostic+")",stage==="INDEX_LOOKUP"?503:502)
  }
})
// Resolve one potential companion only when a still image is opened.
galleryMemoryRouter.post("/live-pair",async(c)=>{
  try{
    const g=await context(c);if(!g)return fail(c,"无权访问实况照片。",403)
    const body=await c.req.json().catch(()=>({}))
    if(!safeFid(body.fid))return fail(c,"无效的照片 ID。")
    const s=await getState(g);if(!s)return ok(c,{item:null})
    const epoch=visibleEpoch(s)
    const still=await first(g.db,"SELECT fid,folder,full_path,name,kind,day FROM "+I+" WHERE scope=? AND fid=? AND +epoch>=?",g.scope,body.fid,epoch)
    if(!still||!g.allowed(still.full_path)||still.kind!=="image"||!liveStillStem(still.name))return ok(c,{item:null})
    const candidates=await rows(g.db,"SELECT * FROM "+I+" INDEXED BY private_gallery_live_mov WHERE scope=? AND folder=? AND kind='video' AND name COLLATE NOCASE=? AND +epoch>=? AND day=? AND size>0 AND size<=104857600 LIMIT 3",g.scope,still.folder,liveStillStem(still.name)+".mov",epoch,still.day)
    const pair=chooseLivePair(still,candidates.filter(f=>g.allowed(f.full_path)))
    return ok(c,{item:pair?(await serialize(c,g,[pair]))[0]:null,match:pair?"same-name-and-day":null})
  }catch(e){return galleryFailure(c,e,"暂时无法检查实况照片。")}
})
// Thumbnail URLs expire independently from the durable index. Page plans are
// small derived hints, never a second authoritative media index. Resolve only
// a visible, authorized anchor by FID; upstream responses are matched by FID.
const TP="private_gallery_thumbnail_plan",TP_TTL=12*HOUR
const thumbPlanSchema="CREATE TABLE IF NOT EXISTS "+TP+" (scope TEXT NOT NULL,folder TEXT NOT NULL,updated_at INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(scope,folder))"
export function galleryThumbPlanSql(){
 return "SELECT json_group_array(fid) AS payload FROM (SELECT fid FROM "+I+" WHERE scope=? AND folder=? AND +epoch>=? ORDER BY name COLLATE NOCASE,fid LIMIT 30001)"
}
async function readThumbPlan(g:GalleryCtx,folder:string){
 try{return await first(g.db,"SELECT updated_at,payload FROM "+TP+" WHERE scope=? AND folder=?",g.scope,folder)}
 catch(e){if(!missingTable(e))throw e;return null}
}
async function thumbPageHint(g:GalleryCtx,s:any,f:any){
 const cached=await readThumbPlan(g,f.folder),now=Date.now()
 function findPlan(v:any){try{const ids=JSON.parse(v?.payload||"[]");return Array.isArray(ids)?ids.indexOf(f.fid):-1}catch{return -1}}
 const hit=findPlan(cached)
 if(cached&&(now-Number(cached.updated_at)<TP_TTL&&hit>=0||now-Number(cached.updated_at)<10*60000))return hit<0?null:Math.floor(hit/100)
 // One bounded SQL scan per folder per 12h. Share the existing heavy-read
 // allowance; if unavailable, no unbounded scan or quota bypass occurs.
 const claim=await reserveHeavyRead(g);if(!claim)return null
 let actual:number|undefined
 try{
  const result=await query(g.db,galleryThumbPlanSql(),g.scope,f.folder,visibleEpoch(s)).all()
  actual=Number(result.meta?.rows_read)
  const payload=String(result.results?.[0]?.payload||"[]")
  if(payload.length>1500000)return null
  await g.db.prepare(thumbPlanSchema).run()
  await query(g.db,"INSERT INTO "+TP+"(scope,folder,updated_at,payload) VALUES(?,?,?,?) ON CONFLICT(scope,folder) DO UPDATE SET updated_at=excluded.updated_at,payload=excluded.payload",g.scope,f.folder,now,payload).run()
  const index=findPlan({payload})
  return index<0?null:Math.floor(index/100)
 }finally{if(Number.isFinite(actual)&&actual!>=0)await reconcileHeavyRead(g,claim,actual!)}
}
galleryMemoryRouter.post("/thumbnail-page",async(c)=>{
 try{
  const g=await context(c);if(!g)return fail(c,"无权读取相册缩略图。",403)
  const body=await c.req.json().catch(()=>({}));if(!safeFid(body.fid))return fail(c,"无效媒体标识。")
  const s=await getState(g);if(!s)return ok(c,{items:[]})
  const f=await first(g.db,"SELECT fid,folder,name,full_path FROM "+I+" WHERE scope=? AND fid=? AND +epoch>=?",g.scope,body.fid,visibleEpoch(s))
  if(!f||!g.allowed(f.full_path)||!g.allowed(f.folder))return fail(c,"媒体不在当前相册。",404)
  const parent=f.folder===GALLERY_ROOT?{fid:"0",page:0}:await first(g.db,"SELECT fid,page,done FROM "+Q+" WHERE scope=? AND epoch>=? AND path=? ORDER BY epoch DESC LIMIT 1",g.scope,visibleEpoch(s),f.folder)
  if(!parent||!safeFid(parent.fid))return ok(c,{items:[]})
  const driver=await getDriver(g.storage.driver,g.storage);if(!(driver instanceof DriverQuarkUcTv))return fail(c,"存储配置已变化。",409)
  const found=new Map<string,string>(),visited=new Set<number>();let calls=0
  const visit=async(page:number,recent:boolean)=>{
   if(!Number.isSafeInteger(page)||page<0||page>10000||visited.has(page)||calls>=4)return null
   visited.add(page);calls++
   const result=await driver.getIndexPage(parent.fid,page,recent)
   for(const item of result.files){
    if(Number(item.isdir)===1||!safeFid(item.fid)||!safeName(item.filename)||!mediaKind(item.filename)||!g.allowed(f.folder+"/"+item.filename))continue
    const thumb=safeThumb(item.thumbnail_url);if(thumb)found.set(item.fid,thumb)
   }
   return result
  }
  if(body.recent===true)await visit(0,true)
  else{
   const hint=await thumbPageHint(g,s,f)
   if(hint===null)return ok(c,{items:[]})
   // Full-scan list order is filename ascending. Local rank is only a hint:
   // non-media items, natural collation and concurrent uploads can shift it.
   let page=Math.min(10000,Math.max(0,hint)),result=await visit(page,false)
   if(!found.has(f.fid)&&result){
    const max=typeof result.total==="number"?Math.max(0,Math.ceil(result.total/100)-1):10000
    if(page>max){page=max;result=await visit(page,false)}
    const target=f.name.toLowerCase(),names=result?.files?.filter(x=>!Number(x.isdir)).map(x=>String(x.filename||"").toLowerCase())||[]
    const direction=names.length&&target<names[0]?-1:names.length&&target>names[names.length-1]?1:0
    const alternatives=direction?[page+direction,page+2*direction,page-direction]:[page-1,page+1,page+2]
    for(const p of alternatives)if(!found.has(f.fid)&&p>=0&&p<=max)await visit(p,false)
   }
  }
  return ok(c,{items:[...found].map(([id,thumb])=>({id,thumb})),found:found.has(f.fid)})
 }catch(e){return galleryFailure(c,e,"缩略图刷新暂时不可用。")}
})

// Fixed sort expressions, all client inputs bound; stable keyset cursor avoids OFFSET scans.
export function timelineQuery(params: {sort?:string;kind?:string;month?:string;q?:string;key?:string;fid?:string}) {
  const sort=["new","old","name","size"].includes(params.sort||"")?params.sort:"new"
  const col=sort==="name"?"name COLLATE NOCASE":sort==="size"?"size":sort==="old"?"CASE WHEN day='0000-00-00' THEN '9999-99-99' ELSE day END":"day"
  const desc=sort==="new"||sort==="size"
  const filters:string[]=[],args:any[]=[]
  if(params.kind==="image"||params.kind==="video"){filters.push("kind=?");args.push(params.kind)}
  if(params.month==="0000-00"){filters.push("day='0000-00-00'")}
  else if(/^(19|20)\d{2}-(0[1-9]|1[0-2])$/.test(params.month||"")) {
    const month=params.month!,y=Number(month.slice(0,4)),m=Number(month.slice(5))
    const next=(m===12?y+1:y)+"-"+String(m===12?1:m+1).padStart(2,"0")
    filters.push("day>=? AND day<?");args.push(month+"-01",next+"-01")
  }
  const q=String(params.q||"").trim().slice(0,120)
  if(q){filters.push("(instr(lower(name),lower(?))>0 OR instr(lower(folder),lower(?))>0 OR instr(lower(tag),lower(?))>0)");args.push(q,q,q)}
  const baseWhere=filters.length?" AND "+filters.join(" AND "):"",baseArgs=args.slice()
  const key=params.key
  let cursor:{key:string;fid:string}|null=null
  if(safeFid(params.fid)&&typeof key==="string"&&key.length<=512){
    const valid=sort==="size"?/^\d{1,16}$/.test(key):sort==="name"?key.length>0:/^\d{4}-\d{2}-\d{2}$/.test(key)
    if(valid){cursor={key,fid:params.fid!};const value=sort==="size"?Number(key):key;filters.push("("+col+(desc?"<?":">?")+" OR ("+col+"=? AND fid>?))");args.push(value,value,params.fid)}
  }
  return {sort,baseWhere,baseArgs,cursor,where:filters.length?" AND "+filters.join(" AND "):"",args,order:col+(desc?" DESC":" ASC")+",fid ASC",key:(f:IndexedMedia)=>String(sort==="name"?f.name:sort==="size"?f.size:sort==="old"&&f.day==="0000-00-00"?"9999-99-99":f.day)}
}
galleryMemoryRouter.get("/timeline",async(c)=>{
  try{
    const g=await context(c);if(!g)return fail(c,"无权访问相册索引。",403)
    const s=await getState(g)
    if(!s)return ok(c,{items:[],next:null,epoch:1})
    const plan=timelineQuery({sort:c.req.query("sort"),kind:c.req.query("kind"),month:c.req.query("month"),q:c.req.query("q"),key:c.req.query("key")||c.req.query("day"),fid:c.req.query("fid")})
    const kind=c.req.query("kind")
    const indexed=kind==="image"||kind==="video"?"private_gallery_stream_kind":"private_gallery_stream"
    const limit=PAGE_SIZE+1,minEpoch=visibleEpoch(s)
    let items:any[]
    // Other sorts and substring search cannot use the default ordered index.
    // Reserve account-friendly allowance before a potentially wide scan.
    const expensive=plan.sort!=="new"||!!String(c.req.query("q")||"").trim()
    const claim=expensive?await reserveHeavyRead(g):null
    if(expensive&&!claim)return fail(c,"今日高级排序或搜索读取预算已用完。可继续使用最新优先和月份筛选。",429)
    let actual=0,known=true
    const read=async(sql:string,...args:any[])=>{
      const result=await query(g.db,sql,...args).all()
      if(claim){const n=result?.meta?.rows_read;if(typeof n==="number"&&Number.isFinite(n)&&n>=0)actual+=n;else known=false}
      return (result.results||[]) as any[]
    }
    if(plan.sort==="new"){
      const base="SELECT * FROM "+I+" INDEXED BY "+indexed+" WHERE scope=? AND +epoch>=?"+plan.baseWhere
      const args=[g.scope,minEpoch,...plan.baseArgs],order=" ORDER BY day DESC,fid ASC LIMIT "
      if(plan.cursor){
        const same=await read(base+" AND day=? AND fid>?"+order+limit,...args,plan.cursor.key,plan.cursor.fid)
        const rest=same.length<limit?await read(base+" AND day<?"+order+(limit-same.length),...args,plan.cursor.key):[]
        items=same.concat(rest)
      }else items=await read(base+order+limit,...args)
    }else items=await read("SELECT * FROM "+I+" WHERE scope=? AND epoch>=?"+plan.where+" ORDER BY "+plan.order+" LIMIT "+limit,g.scope,minEpoch,...plan.args)
    if(claim&&known)await reconcileHeavyRead(g,claim,actual)
    const page=items.slice(0,PAGE_SIZE),last=page[page.length-1]
    return ok(c,{items:await serialize(c,g,page,visibleEpoch(s)),next:items.length>PAGE_SIZE&&last?{key:plan.key(last),fid:last.fid}:null,epoch:Number(s.epoch)})
  }catch(e){return galleryFailure(c,e,"暂时无法读取照片，请稍后重试。")}
})

// ---------------------------------------------------------------------------
// Garbage collection (audit invariant I-6: D1 rows stay O(current files)).
//
// Nothing else ever deletes from the gallery tables, so without this the
// database only grows: a pass leaves the files it no longer saw at an older
// epoch, every pass leaves a full copy of the previous queue, and a change of
// the access list or mount leaves a whole stale scope behind.
//
// Only rows no reader can see are removed:
// - items and queue rows of the current scope below its visible epoch, which
//   only ever rises (a pass bumps epoch and clears done, then sets done);
// - every row of another scope whose last scan step ("day", set by each claim)
//   is more than GALLERY_GC_STALE_DAYS old, then its stats and state;
// - budget rows older than GALLERY_GC_KEEP_DAYS.
// Each statement re-checks its condition when it runs and skips a scope whose
// scan lease is held, so it cannot race a scan step's read-then-write. It runs
// after the scan step of the same invocation, deletes a bounded number of rows
// per tick and charges D1's own row counts to the daily write budget, and it
// stops for the day once half the budget is spent, so indexing keeps priority.
export const GALLERY_GC_ROWS=500, GALLERY_GC_STALE_DAYS=30, GALLERY_GC_KEEP_DAYS=60, GALLERY_GC_WRITE_LIMIT=DAILY_WRITE_BUDGET/2
const gcVisible="(SELECT max(1,epoch-(CASE WHEN done THEN 0 ELSE 1 END)) FROM "+S+" WHERE scope=?)"
const gcIdle="NOT EXISTS(SELECT 1 FROM "+S+" WHERE scope=? AND lease<>'' AND lease_until>?)"
const gcStale="(SELECT day FROM "+S+" WHERE scope=?) BETWEEN '0' AND ?"
// Params: scope, scope (visible epoch), limit, scope, now (lease).
export const galleryGcItemsSql="DELETE FROM "+I+" WHERE rowid IN (SELECT rowid FROM "+I+" INDEXED BY private_gallery_shuffle WHERE scope=? AND epoch<"+gcVisible+" LIMIT ?) AND "+gcIdle
export const galleryGcQueueSql="DELETE FROM "+Q+" WHERE rowid IN (SELECT rowid FROM "+Q+" INDEXED BY private_gallery_queue_next WHERE scope=? AND epoch<"+gcVisible+" LIMIT ?) AND "+gcIdle
// Params: current scope, cutoff day, now (lease).
export const galleryGcStaleScopeSql="SELECT scope FROM "+S+" WHERE scope<>? AND day BETWEEN '0' AND ? AND NOT (lease<>'' AND lease_until>?) ORDER BY day,scope LIMIT 1"
// Params: stale, limit, stale, cutoff, stale, now.
export const galleryGcStaleItemsSql="DELETE FROM "+I+" WHERE rowid IN (SELECT rowid FROM "+I+" WHERE scope=? LIMIT ?) AND "+gcStale+" AND "+gcIdle
export const galleryGcStaleQueueSql="DELETE FROM "+Q+" WHERE rowid IN (SELECT rowid FROM "+Q+" WHERE scope=? LIMIT ?) AND "+gcStale+" AND "+gcIdle
// Params: stale, stale, cutoff, stale, now, stale, stale. Only once the scope holds no rows.
const gcEmpty="NOT EXISTS(SELECT 1 FROM "+I+" WHERE scope=?) AND NOT EXISTS(SELECT 1 FROM "+Q+" WHERE scope=?)"
export const galleryGcStaleStatsSql="DELETE FROM "+A+" WHERE scope=? AND "+gcStale+" AND "+gcIdle+" AND "+gcEmpty
export const galleryGcStaleStateSql="DELETE FROM "+S+" WHERE scope=? AND "+gcStale+" AND "+gcIdle+" AND "+gcEmpty
const utcDayBefore=(now:number,days:number)=>new Date(now-days*24*HOUR).toISOString().slice(0,10)
const rowsWritten=(r:any)=>{const n=Number(r?.meta?.rows_written);return Number.isFinite(n)&&n>0?n:0}

export async function collectGalleryGarbage(g:Pick<GalleryCtx,"db"|"scope">,now=Date.now(),limit=GALLERY_GC_ROWS){
  const day=new Date(now).toISOString().slice(0,10),db=g.db
  try{
    const budget=await first(db,"SELECT write_units FROM "+B+" WHERE day=?",day)
    if(Number(budget?.write_units||0)>GALLERY_GC_WRITE_LIMIT)return null
    const cutoff=utcDayBefore(now,GALLERY_GC_STALE_DAYS)
    const stale=(await first(db,galleryGcStaleScopeSql,g.scope,cutoff,now))?.scope as string|undefined
    const statements=[
      query(db,galleryGcItemsSql,g.scope,g.scope,limit,g.scope,now),
      query(db,galleryGcQueueSql,g.scope,g.scope,limit,g.scope,now),
      query(db,"DELETE FROM "+B+" WHERE day<?",utcDayBefore(now,GALLERY_GC_KEEP_DAYS)),
    ]
    if(stale){
      const guard=[stale,limit,stale,cutoff,stale,now]
      statements.push(query(db,galleryGcStaleItemsSql,...guard),query(db,galleryGcStaleQueueSql,...guard))
    }
    const results=await db.batch(statements)
    const changes=results.map((r:any)=>Number(r?.meta?.changes||0))
    let written=results.reduce((a:number,r:any)=>a+rowsWritten(r),0)
    // Side tables that may not exist on every installation; a stale scope's
    // state row goes last, because the other conditions read its "day".
    let staleDone=false
    const tail:[string,...any[]][]=[["DELETE FROM "+R+" WHERE day<?",utcDayBefore(now,GALLERY_GC_KEEP_DAYS)]]
    if(stale){
      const guard=[stale,stale,cutoff,stale,now,stale,stale]
      tail.push(["DELETE FROM "+TP+" WHERE scope=? AND "+gcStale+" AND "+gcIdle+" AND "+gcEmpty,...guard],[galleryGcStaleStatsSql,...guard],[galleryGcStaleStateSql,...guard])
    }
    for(const [i,sql] of tail.entries()){
      try{
        const r=await query(db,...sql).run()
        written+=rowsWritten(r)
        if(stale&&i===tail.length-1)staleDone=Number(r?.meta?.changes||0)>0
      }catch(e){if(!missingTable(e))throw e}
    }
    if(written>0)await query(db,"INSERT INTO "+B+"(day,pages,write_units) VALUES(?,0,?) ON CONFLICT(day) DO UPDATE SET write_units=write_units+excluded.write_units",day,written).run()
    const removed={items:changes[0],queue:changes[1],budget_days:changes[2],stale_scope:stale?stale.slice(0,8):"",stale_items:changes[3]||0,stale_queue:changes[4]||0,stale_done:staleDone,rows_written:written}
    if(removed.items||removed.queue||removed.stale_items||removed.stale_queue||removed.stale_done)console.log("[GalleryGC] removed",removed)
    return removed
  }catch(e){
    if(missingTable(e))return null
    console.warn("[GalleryGC] skipped",String((e as any)?.message||e).slice(0,200))
    return null
  }
}
// ---------------------------------------------------------------------------
// 「排除目录」 sweep. The rules hide covered rows from every read at once and
// the scanner no longer lists them; this removes the rows already indexed:
// the queue first (so the scanner stops visiting those folders), then the
// media, then saved thumbnail plans. One rowid-ordered page per cron tick,
// matched in JS, so each row is read once per rule change and no index on
// paths is needed. Once media were removed the stats are recounted in full,
// once, at the end (per-month marks would recount the same large months over
// and over while the sweep runs). Writes are charged to the shared write
// budget, with a higher ceiling than scanning; reads are counted per day in
// the sweep's own record and stop the sweep at GALLERY_EXCLUDE_READ_LIMIT.
export const GALLERY_EXCLUDE_SCAN=1500, GALLERY_EXCLUDE_WRITE_LIMIT=60000, GALLERY_EXCLUDE_READ_LIMIT=500000
// Rowid access only. D1 keeps no ANALYZE statistics, and without them SQLite
// prefers any index starting with scope; every row has the one scope, so that
// reads the whole table for each statement (2026-12-08 in production: about
// 67,000 rows read per 90-row delete, 130,000 per page scanned, which spent
// the account's daily read allowance). NOT INDEXED leaves only the rowid.
export const gallerySweepScanSql=(table:string,cols:string)=>"SELECT rowid AS r,"+cols+" FROM "+table+" NOT INDEXED WHERE rowid>? AND scope=? ORDER BY rowid LIMIT ?"
export function gallerySweepDeleteSql(table:string,n:number){
  if(!Number.isInteger(n)||n<1||n>90)throw Error("GALLERY_SWEEP_DELETE_COUNT")
  return "DELETE FROM "+table+" NOT INDEXED WHERE rowid IN ("+Array(n).fill("?").join(",")+") AND scope=?"
}
// Parameters: scope, folder, folder+"/", folder+"0" (the folder and its subtree).
export const galleryDropFolderSql="DELETE FROM "+Q+" WHERE scope=? AND (path=? OR (path>=? AND path<?))"
type GallerySweep={sig:string,scope:string,phase:"queue"|"items"|"plans"|"done",cursor:number,removed:number,started:number,finished:number,media?:number,read_day?:string,reads?:number}
const sweepSig=(rules:readonly string[])=>String(stableHash(rules.join("\n")))+":"+rules.length
const sweepUpsertSql="INSERT INTO "+X+"(key,value,updated_at) VALUES('exclude_sweep',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at"
async function readSweep(db:any):Promise<GallerySweep|null>{
  try{const v=(await first(db,"SELECT value FROM "+X+" WHERE key='exclude_sweep'"))?.value;return v?JSON.parse(v):null}
  catch(e){if(missingTable(e)||e instanceof SyntaxError)return null;throw e}
}
export async function gallerySweepPending(db:any){const m=await readSweep(db);return !!m&&m.phase!=="done"}
const rowidChunks=(table:string,ids:number[],scope:string,db:any)=>{
  const out:any[]=[]
  for(let i=0;i<ids.length;i+=90){const part=ids.slice(i,i+90);out.push(query(db,gallerySweepDeleteSql(table,part.length),...part,scope))}
  return out
}
const rowsRead=(r:any)=>{const n=Number(r?.meta?.rows_read);return Number.isFinite(n)&&n>0?n:0}
export async function sweepGalleryExcludes(g:Pick<GalleryCtx,"db"|"scope"|"ignored"|"excludes">,now=Date.now(),scan=GALLERY_EXCLUDE_SCAN,readLimit=GALLERY_EXCLUDE_READ_LIMIT){
  if(!g.excludes.rules.length)return null
  const db=g.db,day=new Date(now).toISOString().slice(0,10)
  try{
    const sig=sweepSig(g.excludes.rules)
    let m=await readSweep(db)
    // New rules, or a new scope: start over (the scope's rows are new to them).
    if(!m||m.sig!==sig||m.scope!==g.scope)m={sig,scope:g.scope,phase:"queue",cursor:0,removed:0,started:now,finished:0}
    if(m.phase==="done")return null
    let reads=m.read_day===day?Number(m.reads||0):0
    if(reads>=readLimit)return null
    const budget=await first(db,"SELECT write_units FROM "+B+" WHERE day=?",day)
    if(Number(budget?.write_units||0)>GALLERY_EXCLUDE_WRITE_LIMIT)return null
    const statements:any[]=[],phase=m.phase
    let removed=0
    if(phase==="queue"||phase==="items"){
      const table=phase==="queue"?Q:I,col=phase==="queue"?"path":"full_path"
      const page=await query(db,gallerySweepScanSql(table,col+" AS p"),m.cursor,g.scope,scan).all()
      const list=(page.results||[]) as any[]
      reads+=rowsRead(page)
      // A page reads about its own size; anything far beyond that is a bad plan: stop for the day.
      if(rowsRead(page)>2*scan+100){reads=Math.max(reads,readLimit);console.warn("[GalleryExclude] page read "+rowsRead(page)+" rows; paused for today")}
      const hit=list.filter(x=>g.ignored(String(x.p)))
      removed=hit.length
      statements.push(...rowidChunks(table,hit.map(x=>Number(x.r)),g.scope,db))
      if(phase==="items")m={...m,media:Number(m.media||0)+removed}
      const last=list.length<scan
      // The media are all removed: recount the stats once, in full.
      if(last&&phase==="items"&&Number(m.media||0)>0)statements.push(query(db,"UPDATE "+S+" SET stats_dirty='*' WHERE scope=?",g.scope))
      m=last?{...m,phase:phase==="queue"?"items":"plans",cursor:0}:{...m,cursor:Number(list[list.length-1].r)}
    }else{
      let folders:string[]=[]
      try{folders=(await rows(db,"SELECT folder FROM "+TP+" WHERE scope=?",g.scope)).map(x=>String(x.folder)).filter(f=>g.ignored(f))}catch(e){if(!missingTable(e))throw e}
      for(let i=0;i<folders.length;i+=90){const part=folders.slice(i,i+90);statements.push(query(db,"DELETE FROM "+TP+" WHERE scope=? AND folder IN ("+part.map(()=>"?").join(",")+")",g.scope,...part))}
      removed=folders.length
      m={...m,phase:"done",cursor:0,finished:now}
    }
    m={...m,removed:m.removed+(phase==="plans"?0:removed),read_day:day,reads}
    statements.push(query(db,sweepUpsertSql,JSON.stringify(m),now))
    const results=await db.batch(statements)
    const written=results.reduce((a:number,r:any)=>a+rowsWritten(r),0)
    // Charge the batch's reads to the next run (the record above is already written).
    const batchReads=results.reduce((a:number,r:any)=>a+rowsRead(r),0)
    if(batchReads>0)await query(db,sweepUpsertSql,JSON.stringify({...m,reads:reads+batchReads}),now).run()
    if(written>0)await query(db,"INSERT INTO "+B+"(day,pages,write_units) VALUES(?,0,?) ON CONFLICT(day) DO UPDATE SET write_units=write_units+excluded.write_units",day,written).run()
    const out={phase,removed,next:m.phase,total:m.removed,rows_written:written,rows_read:reads+batchReads}
    if(removed||m.phase!==phase)console.log("[GalleryExclude] swept",out)
    return out
  }catch(e){
    if(missingTable(e))return null
    console.warn("[GalleryExclude] skipped",String((e as any)?.message||e).slice(0,200))
    return null
  }
}
const sweepView=(m:GallerySweep|null)=>m?{phase:m.phase,removed:m.removed,started:m.started,finished:m.finished}:null
galleryMemoryRouter.get("/excludes",async(c)=>{
  try{
    const g=await context(c);if(!g)return fail(c,"无权管理相册排除目录。",403)
    return ok(c,{text:g.excludes.text,rules:g.excludes.rules,sweep:sweepView(await readSweep(g.db))})
  }catch(e){return galleryFailure(c,e,"暂时无法读取排除目录。")}
})
// Saving takes effect at once for every read and scan. Rows already indexed
// are swept by the cron. A rule taken away cannot bring back rows that were
// removed, so the next complete pass is made due to index those folders again.
galleryMemoryRouter.post("/excludes",async(c)=>{
  try{
    const g=await context(c);if(!g)return fail(c,"无权管理相册排除目录。",403)
    const body=await c.req.json().catch(()=>({}))
    const next=parseGalleryExcludes(typeof body?.text==="string"?body.text:"")
    if(next.errors.length)return fail(c,next.errors.slice(0,5).join("；"),400)
    const now=Date.now(),restored=g.excludes.rules.some(r=>!next.rules.includes(r))
    const m:GallerySweep={sig:sweepSig(next.rules),scope:g.scope,phase:next.rules.length?"queue":"done",cursor:0,removed:0,started:now,finished:next.rules.length?0:now}
    await ensureGallerySettings(g.db)
    const batch=[
      query(g.db,"INSERT INTO "+X+"(key,value,updated_at) VALUES('exclude',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",next.text.trim(),now),
      query(g.db,sweepUpsertSql,JSON.stringify(m),now),
    ]
    if(restored)batch.push(query(g.db,"UPDATE "+S+" SET completed_at=0 WHERE scope=? AND done=1",g.scope))
    await g.db.batch(batch)
    return ok(c,{text:next.text.trim(),rules:next.rules,sweep:sweepView(m),restored})
  }catch(e){return galleryFailure(c,e,"保存排除目录失败，请稍后重试。")}
})
async function ensureGallerySettings(db:any){await db.prepare(settingsSchema).run()}
export { schema as gallerySchema, settingsSchema as gallerySettingsSchema }
