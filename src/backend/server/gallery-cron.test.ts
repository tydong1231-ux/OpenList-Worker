import assert from "node:assert/strict"
import { test } from "node:test"
import { DatabaseSync } from "node:sqlite"
import { GALLERY_HOT_PER_TICK, GALLERY_HOT_CHECK_UNITS, GALLERY_HOT_INDEX_UNITS, galleryHotReserve, galleryLaneCeiling } from "./gallery-memory"
import { GALLERY_CRON, shouldRunGalleryCron, galleryFidLookupSql, galleryLiveLookupSql, galleryRecentSql, galleryTaskCas, galleryStatsRefreshSql, galleryStatsMonthsSql, galleryRecentTaskSql, galleryRecentTaskArgs, galleryQueueIndexes, galleryFullTaskSql, galleryLaneTaskCas, galleryCompleteFullSql, galleryProgressSql, galleryPrefersRecent, galleryLaneBudget, galleryNeedsFullSql } from "./gallery-memory"

test("cron runs every five minutes all day; while a full pass runs every other tick goes to the recent lane",()=>{
  const at=(h:number,m:number)=>Date.UTC(2026,10,25,h,m)
  assert.equal(GALLERY_CRON,"*/5 * * * *")
  for(let h=0;h<24;h++)for(let m=0;m<60;m++){
    assert.equal(shouldRunGalleryCron(at(h,m)),m%5===0,h+":"+m)
    if(m%5===0)assert.equal(galleryPrefersRecent(at(h,m)),m%10===0)
  }
})

test("the hot checks' reserve covers every remaining tick of the UTC day and only ever shrinks",()=>{
  const day=Date.UTC(2026,11,19),tick=GALLERY_HOT_PER_TICK*GALLERY_HOT_CHECK_UNITS
  assert.equal(galleryHotReserve(day),288*tick+GALLERY_HOT_INDEX_UNITS)
  assert.equal(galleryHotReserve(day+12*3600000),144*tick+GALLERY_HOT_INDEX_UNITS)
  assert.equal(galleryHotReserve(day+86400000-1),tick+GALLERY_HOT_INDEX_UNITS)
  assert.equal(galleryHotReserve(day+86400000),galleryHotReserve(day),"a new day starts a new reserve")
  let last=Infinity
  for(let t=day;t<day+86400000;t+=60000){
    const r=galleryHotReserve(t);assert.ok(r<=last);last=r
    // Hot checks may use the whole budget; the other lanes stop below the reserve.
    assert.equal(galleryLaneCeiling(true,t,false),40000-1600)
    assert.equal(galleryLaneCeiling(true,t,true),40000-r-1600)
    assert.equal(galleryLaneCeiling(false,t,true),Math.min(36000,40000-r)-1600)
    assert.ok(galleryLaneCeiling(true,t,false)-galleryLaneCeiling(true,t,true)>=r)
  }
})

test("gallery lookup plans use bounded index seeks even after ANALYZE",()=>{
  const db=new DatabaseSync(":memory:")
  try{
    db.exec(`CREATE TABLE private_gallery_items(scope TEXT NOT NULL,epoch INTEGER NOT NULL,fid TEXT NOT NULL,folder TEXT NOT NULL,name TEXT NOT NULL,kind TEXT NOT NULL,day TEXT NOT NULL,size INTEGER NOT NULL,tag TEXT NOT NULL,shuffle INTEGER NOT NULL,PRIMARY KEY(scope,fid));
    CREATE INDEX private_gallery_shuffle ON private_gallery_items(scope,epoch,shuffle,fid);
    CREATE INDEX private_gallery_stream ON private_gallery_items(scope,day DESC,fid);
    CREATE INDEX private_gallery_stream_kind ON private_gallery_items(scope,kind,day DESC,fid);
    CREATE INDEX private_gallery_live_mov ON private_gallery_items(scope,folder,name COLLATE NOCASE) WHERE kind='video';
    CREATE TABLE private_gallery_stats(scope TEXT PRIMARY KEY,signature TEXT NOT NULL,updated_at INTEGER NOT NULL,payload TEXT NOT NULL);`)
    const insert=db.prepare("INSERT INTO private_gallery_items VALUES(?,?,?,?,?,?,?,?,?,?)")
    db.exec("BEGIN")
    for(let i=0;i<30000;i++)insert.run("s",i%3===0?2:1,"f"+i,"/folder"+(i%100),"p"+i+".heic","image","2026-11-24",1000,"",i)
    insert.run("s",2,"mov","/folder1","p1.MOV","video","2026-11-24",1000,"",30000)
    db.exec("COMMIT; ANALYZE")
    const plan=(sql:string,...args:(string|number)[])=>db.prepare("EXPLAIN QUERY PLAN "+sql).all(...args).map(r=>String(r.detail)).join("\n")
    const fid=galleryFidLookupSql(2)
    assert.match(plan(fid,"f1","f2","s",1),/scope=\? AND fid=\?/)
    assert.equal(db.prepare(fid).all("f1","f2","s",1).length,2)
    assert.equal(db.prepare(fid).all("f1","f2","s",2).length,0)
    const recent=galleryRecentSql("fid,day")
    const rp=plan(recent,"s",1)
    assert.match(rp,/private_gallery_stream/)
    assert.doesNotMatch(rp,/TEMP B-TREE/)
    assert.equal(db.prepare(recent).all("s",1).length,64)
    const live=galleryLiveLookupSql(2),args=["f1","/folder1","p1.mov","2026-11-24","f2","/folder2","p2.mov","2026-11-24","s",1] as const
    assert.match(plan(live,...args),/folder=\? AND name=\?/)
    assert.deepEqual(db.prepare(live).all(...args).map(r=>r.fid),["f1"])
    insert.run("s",2,"mov2","/folder1","p1.mov","video","2026-11-24",1000,"",30001)
    assert.equal(db.prepare(live).all(...args).length,0)
    const months=galleryStatsMonthsSql(2),monthArgs=["2026-11-00","2026-11-99","2026-10-00","2026-10-99","s",1] as const
    const mp=plan(months,...monthArgs)
    assert.match(mp,/SEARCH i USING INDEX private_gallery_stream \(scope=\? AND day>\? AND day<\?\)/)
    assert.doesNotMatch(mp,/SCAN i\b/)
    assert.deepEqual(db.prepare(months).all(...monthArgs).map(r=>({...r})),[{month:"2026-11",kind:"image",n:30000,tagged:0},{month:"2026-11",kind:"video",n:2,tagged:0}])
    const refresh=db.prepare(galleryStatsRefreshSql)
    refresh.run("s","first",1000,"s",1,"s",null,"s",null)
    const stats=()=>db.prepare("SELECT signature,payload FROM private_gallery_stats WHERE scope='s'").get()!
    assert.equal(JSON.parse(String(stats().payload)).reduce((n:number,m:any)=>n+m.n,0),30002)
    // A refresh that read an older version (here: no row yet) publishes nothing.
    assert.equal(refresh.run("s","second",2000,"s",1,"s",null,"s",null).changes,0)
    assert.equal(stats().signature,"first")
    assert.equal(refresh.run("s","second",3000,"s",2,"s","first","s",999).changes,0)
    assert.equal(refresh.run("s","second",3000,"s",2,"s","first","s",1000).changes,1)
    assert.equal(stats().signature,"second")
    assert.equal(JSON.parse(String(stats().payload)).reduce((n:number,m:any)=>n+m.n,0),10002)
  }finally{db.close()}
})

test("stale queue cursor cannot acquire a released lease or advance a page twice",()=>{
  const db=new DatabaseSync(":memory:")
  try{
    db.exec(`CREATE TABLE private_gallery_state(scope TEXT PRIMARY KEY,epoch INTEGER,done INTEGER,lease TEXT,lease_until INTEGER);
    CREATE TABLE private_gallery_queue(scope TEXT,epoch INTEGER,fid TEXT,path TEXT,done INTEGER,page INTEGER,recent_page INTEGER,next_check INTEGER,PRIMARY KEY(scope,epoch,fid));
    INSERT INTO private_gallery_state VALUES('s',2,0,'',0);
    INSERT INTO private_gallery_queue VALUES('s',2,'dir','/dir',0,0,0,0);`)
    const claim=db.prepare("UPDATE private_gallery_state SET lease=?,lease_until=? WHERE scope=? AND epoch=? AND done=? AND (lease='' OR lease_until<?) AND "+galleryTaskCas)
    const take=(lease:string,page:number)=>claim.run(lease,200,"s",2,0,100,"s",2,"dir","/dir",0,page,0,0).changes
    assert.equal(take("first",0),1)
    assert.equal(take("concurrent",0),0)
    db.exec("UPDATE private_gallery_queue SET page=1 WHERE scope='s'; UPDATE private_gallery_state SET lease='',lease_until=0 WHERE scope='s'")
    assert.equal(take("stale",0),0)
    assert.equal(take("next",1),1)
  }finally{db.close()}
})


test("recent lane can revisit completed and incomplete directories without advancing full cursor",()=>{
  const db=new DatabaseSync(":memory:")
  try{
    db.exec("CREATE TABLE private_gallery_queue(scope TEXT,epoch INTEGER,fid TEXT,path TEXT,depth INTEGER,page INTEGER,done INTEGER,next_check INTEGER,recent_page INTEGER,checked_at INTEGER,recent_due INTEGER,PRIMARY KEY(scope,epoch,fid)); CREATE TABLE private_gallery_items(scope TEXT,epoch INTEGER,fid TEXT,folder TEXT,day TEXT,PRIMARY KEY(scope,fid)); CREATE INDEX private_gallery_stream ON private_gallery_items(scope,day DESC,fid);")
    for(const sql of galleryQueueIndexes)db.exec(sql)
    const add=db.prepare("INSERT INTO private_gallery_queue VALUES('s',1,?,?,?,?,?,?,?,?,?)")
    add.run("0","/root",0,1,1,0,0,0,0)
    add.run("hot","/root/hot",2,60,1,0,0,0,0)
    add.run("cold","/root/cold",5,0,0,0,0,0,0)
    add.run("new","/root/new",3,0,0,0,0,0,-1)
    add.run("backoff","/root/backoff",1,0,0,999999,0,0,999999)
    db.exec("INSERT INTO private_gallery_items VALUES('s',1,'a','/root/hot','2026-11-24')")
    const now=10000,latest=()=>db.prepare(galleryRecentTaskSql).get(...galleryRecentTaskArgs("s",1,1,now,false))!,full=()=>db.prepare(galleryFullTaskSql).get("s",1,now)!
    assert.equal(latest().fid,"hot")
    assert.equal(full().fid,"new")
    const plan=db.prepare("EXPLAIN QUERY PLAN "+galleryRecentTaskSql).all(...galleryRecentTaskArgs("s",1,1,now,false)).map(x=>String(x.detail)).join("\n")
    assert.match(plan,/private_gallery_stream/)
    db.exec("UPDATE private_gallery_queue SET recent_page=1 WHERE fid='hot'")
    assert.equal(latest().fid,"hot");assert.equal(latest().page,60)
    db.exec("UPDATE private_gallery_queue SET recent_page=0,checked_at=10000,recent_due=999999 WHERE fid='hot'")
    assert.equal(latest().fid,"0")
    db.exec("UPDATE private_gallery_queue SET checked_at=10000,recent_due=999999 WHERE fid='0'")
    assert.equal(latest().fid,"new")
    db.exec("UPDATE private_gallery_queue SET recent_due=999999 WHERE fid='new'")
    assert.equal(latest().fid,"cold")
    assert.equal(full().fid,"new")
    // A stale incremental claim cannot win if another lane advanced a cursor.
    db.exec("CREATE TABLE state(lease TEXT);INSERT INTO state VALUES('')")
    const claim=db.prepare("UPDATE state SET lease='l' WHERE "+galleryLaneTaskCas)
    assert.equal(claim.run("s",1,"hot","/root/hot",1,60,0,0,0,0).changes,0)
    assert.equal(claim.run("s",1,"hot","/root/hot",1,60,0,0,999999,10000).changes,1)
    assert.equal(galleryLaneBudget(true),40000);assert.equal(galleryLaneBudget(false),36000)
  }finally{db.close()}
})

test("full receipt is not written until every discovered directory has completed",()=>{
  const db=new DatabaseSync(":memory:")
  try{
    db.exec("CREATE TABLE private_gallery_state(scope TEXT,epoch INTEGER,pages INTEGER,done INTEGER,completed_at INTEGER,last_full_pages INTEGER,last_full_dirs INTEGER,lease TEXT,lease_until INTEGER,error TEXT,stats_dirty TEXT NOT NULL DEFAULT ''); CREATE TABLE private_gallery_queue(scope TEXT,epoch INTEGER,fid TEXT,done INTEGER,checked_at INTEGER); INSERT INTO private_gallery_state VALUES('s',1,843,0,0,0,0,'one',100,'',''); INSERT INTO private_gallery_queue VALUES('s',1,'root',1,100),('s',1,'new',0,0);")
    const finish=db.prepare(galleryCompleteFullSql),state=()=>db.prepare("SELECT * FROM private_gallery_state").get()!
    assert.equal(finish.run(1000,",2026-11",",2026-11","s","one").changes,1)
    assert.equal(state().stats_dirty,",2026-11")
    assert.equal(state().done,0);assert.equal(state().pages,844);assert.equal(state().completed_at,0);assert.equal(state().last_full_pages,0)
    assert.equal(finish.run(2000,",2026-10",",2026-10","s","one").changes,0)
    assert.equal(state().stats_dirty,",2026-11","a stale lease records nothing")
    db.exec("UPDATE private_gallery_state SET lease='two'; UPDATE private_gallery_queue SET done=1 WHERE fid='new';")
    assert.equal(finish.run(2000,"","","s","two").changes,1)
    assert.equal(state().stats_dirty,",2026-11")
    assert.equal(state().done,1);assert.equal(state().completed_at,2000);assert.equal(state().last_full_pages,845);assert.equal(state().last_full_dirs,2)
    const p=db.prepare(galleryProgressSql).get("s",1)!
    assert.equal(p.directories,2);assert.equal(p.directories_done,2);assert.equal(p.recent_checked,1)
    db.exec("UPDATE private_gallery_state SET epoch=2,done=0,pages=0,lease='three';INSERT INTO private_gallery_queue VALUES('s',2,'root',0,0)")
    finish.run(3000,"","","s","three")
    assert.equal(state().completed_at,2000);assert.equal(state().last_full_pages,845);assert.equal(state().last_full_dirs,2)
  }finally{db.close()}
})

test("weekly full reconciliation can start on a non-recent slot after a completed pass",()=>{
  const db=new DatabaseSync(":memory:")
  try{
    db.exec("CREATE TABLE private_gallery_state(done INTEGER,completed_at INTEGER);INSERT INTO private_gallery_state VALUES(1,2000)")
    const need=db.prepare(galleryNeedsFullSql)
    assert.equal(need.get(1999),undefined)
    assert.ok(need.get(2000))
    db.exec("UPDATE private_gallery_state SET done=0")
    assert.ok(need.get(0))
  }finally{db.close()}
})
