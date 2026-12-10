import {test} from "node:test"
import assert from "node:assert/strict"
import {Script,runInContext,createContext} from "node:vm"
import {galleryManifest,galleryServiceWorker,galleryIcon} from "./gallery-pwa"
test("manifest and app artwork",()=>{
 const m=JSON.parse(galleryManifest);assert.equal(m.start_url,"/");assert.equal(m.display,"standalone")
 for(const n of [180,192,512]){const bytes=galleryIcon(String(n))!;assert.deepEqual([...bytes.slice(0,8)],[137,80,78,71,13,10,26,10]);const d=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);assert.equal(d.getUint32(16),n);assert.equal(d.getUint32(20),n)}
 assert.doesNotThrow(()=>new Script(galleryServiceWorker));assert.match(galleryServiceWorker,/TTL_DAYS=30/);assert.match(galleryServiceWorker,/MAX_READABLE=4000,MAX_OPAQUE=1500/);assert.doesNotMatch(galleryServiceWorker,/caches\.open\([^)]*html/i)
 // A lookup is an exact match on the indexed URL, never a per-image scan.
 assert.doesNotMatch(galleryServiceWorker,/ignoreSearch/)
})

type Store=Map<string,Map<string,unknown>>
function harness(sw:string,{now=Date.UTC(2026,11,10)}={}){
 const store:Store=new Map(),scans:string[]=[]
 const bucket=(name:string)=>{
  if(!store.has(name))store.set(name,new Map())
  const files=()=>store.get(name)??new Map()
  return {
   async keys(){scans.push(name);return [...files().keys()].map(url=>({url}))},
   async delete(value:any){return files().delete(typeof value==="string"?value:value.url)},
   async put(url:string,value:unknown){if(!store.has(name))store.set(name,new Map());files().set(url,value)},
   async match(url:string){return files().get(url)??null}
  }
 }
 const clock={now}
 const FakeDate=class extends Date{constructor(...a:any[]){super(...(a.length?a:[clock.now]) as [])}static now(){return clock.now}}
 const listeners:Record<string,Function>={}
 const context:any={self:{location:{origin:"https://test.example"},addEventListener(t:string,f:Function){listeners[t]=f},skipWaiting(){},clients:{claim(){}},navigator:{storage:{estimate:async()=>({usage:0,quota:1e9})}}},
  caches:{open:async(n:string)=>bucket(n),delete:async(n:string)=>store.delete(n)},URL,Date:FakeDate,Promise,Blob,Response,Symbol,Map,Math,Number,String,JSON,crypto}
 createContext(context)
 runInContext(sw+";globalThis.t={persistThumbnail,cachedThumbnail,clearThumbnails,loadIndex,index,keyRevisions,generation:()=>generation};",context)
 return {store,scans,clock,context,listeners,t:context.t}
}
const key=(i:number)=>i.toString(16).padStart(64,"0")

test("thumbnail cache lists each cache once per worker and stays bounded",async()=>{
 const sw=galleryServiceWorker.replace("MAX_OPAQUE=1500","MAX_OPAQUE=48")
 const h=harness(sw)
 for(let i=0;i<12;i++)await h.t.persistThumbnail(key(i),{type:"opaque"},0,undefined,false)
 assert.equal(h.store.get("gallery-thumb-opaque-v2")!.size,12)
 assert.deepEqual(h.scans.sort(),["gallery-thumb-opaque-v2","gallery-thumb-readable-v2"],"each cache is listed once to build the index")
 for(let i=12;i<60;i++)await h.t.persistThumbnail(key(i),{type:"opaque"},0,undefined,false)
 const kept=[...h.store.get("gallery-thumb-opaque-v2")!.keys()]
 assert.equal(kept.length,48,"opaque thumbnails remain bounded by the cap")
 assert.ok(kept.every(u=>!u.includes("/"+key(0)+"?")),"the oldest entry is evicted first")
 assert.equal(h.scans.length,2,"writes and evictions never re-list the cache")
 // Hits are exact URL matches from the index.
 assert.ok(await h.t.cachedThumbnail(key(59)))
 assert.equal(await h.t.cachedThumbnail(key(0)),null)
 assert.equal(h.scans.length,2)
})

test("thumbnail cache survives a worker restart and expires after 30 days",async()=>{
 const h=harness(galleryServiceWorker)
 for(let i=0;i<5;i++)await h.t.persistThumbnail(key(i),{type:"opaque"},0,undefined,i===0)
 // A new worker instance over the same Cache Storage rebuilds its index.
 const h2=harness(galleryServiceWorker);for(const [n,m] of h.store)h2.store.set(n,m)
 for(let i=0;i<5;i++)assert.ok(await h2.t.cachedThumbnail(key(i)),"entry "+i+" is served after a restart")
 assert.equal(h2.scans.length,2)
 // 29 days later still fresh; 31 days later gone from index and storage.
 const h3=harness(galleryServiceWorker,{now:Date.UTC(2026,11,10)+29*864e5});for(const [n,m] of h.store)h3.store.set(n,new Map(m))
 assert.ok(await h3.t.cachedThumbnail(key(1)))
 const h4=harness(galleryServiceWorker,{now:Date.UTC(2026,11,10)+31*864e5});for(const [n,m] of h.store)h4.store.set(n,new Map(m))
 assert.equal(await h4.t.cachedThumbnail(key(1)),null)
 assert.equal(h4.store.get("gallery-thumb-opaque-v2")!.size,0,"expired entries are deleted while the index is built")
})

test("thumbnail cache clear wipes current and retired caches and resets the index",async()=>{
 const h=harness(galleryServiceWorker)
 h.store.set("gallery-thumb-readable-v1",new Map([["https://test.example/@gallery-thumb/x",1]]))
 for(let i=0;i<3;i++)await h.t.persistThumbnail(key(i),{type:"opaque"},0,undefined,false)
 await h.t.clearThumbnails()
 assert.deepEqual([...h.store.keys()].filter(n=>(h.store.get(n)?.size??0)>0),[])
 assert.equal(await h.t.cachedThumbnail(key(1)),null)
 // A write started under the old generation is discarded.
 await h.t.persistThumbnail(key(9),{type:"opaque"},0,undefined,false)
 assert.equal(await h.t.cachedThumbnail(key(9)),null)
 await h.t.persistThumbnail(key(9),{type:"opaque"},h.t.generation(),undefined,false)
 assert.ok(await h.t.cachedThumbnail(key(9)))
})

test("launch images hold at most half of a cache",async()=>{
 const sw=galleryServiceWorker.replace("MAX_OPAQUE=1500","MAX_OPAQUE=10")
 const h=harness(sw)
 for(let i=0;i<20;i++)await h.t.persistThumbnail(key(i),{type:"opaque"},0,undefined,true)
 for(let i=20;i<25;i++)await h.t.persistThumbnail(key(i),{type:"opaque"},0,undefined,false)
 const urls=[...h.store.get("gallery-thumb-opaque-v2")!.keys()]
 assert.equal(urls.length,10)
 assert.ok(urls.filter(u=>u.endsWith("p=1")).length<=5)
 for(let i=20;i<25;i++)assert.ok(await h.t.cachedThumbnail(key(i)))
})
