import {test} from "node:test"
import assert from "node:assert/strict"
import {Script} from "node:vm"
import {galleryManifest,galleryServiceWorker,galleryIcon} from "./gallery-pwa"
test("manifest and app artwork",()=>{
 const m=JSON.parse(galleryManifest);assert.equal(m.start_url,"/");assert.equal(m.display,"standalone")
 for(const n of [180,192,512]){const bytes=galleryIcon(String(n))!;assert.deepEqual([...bytes.slice(0,8)],[137,80,78,71,13,10,26,10]);const d=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);assert.equal(d.getUint32(16),n);assert.equal(d.getUint32(20),n)}
 assert.doesNotThrow(()=>new Script(galleryServiceWorker));assert.match(galleryServiceWorker,/cacheCounts\.get/);assert.match(galleryServiceWorker,/count===undefined\|\|count>=cap/);assert.doesNotMatch(galleryServiceWorker,/caches\.open\([^)]*html/i)
})

test("thumbnail cache avoids repeated whole-cache scans below capacity and stays bounded",async()=>{
 const {runInNewContext}=await import("node:vm")
 let scans=0
 const files=new Map<string,unknown>()
 const bucket={
  async keys(){scans++;return [...files.keys()].map(url=>({url}))},
  async delete(value:any,options?:any){const url=typeof value==="string"?value:value.url;if(options?.ignoreSearch){for(const k of files.keys())if(k.split("?")[0]===url.split("?")[0])return files.delete(k);return false}return files.delete(url)},
  async put(url:string,value:unknown){files.set(url,value)},
  async match(){return null}
 }
 const context:any={self:{location:{origin:"https://test.example"},addEventListener(){},skipWaiting(){},clients:{claim(){}},navigator:{storage:{estimate:async()=>({usage:0,quota:1e9})}}},caches:{open:async()=>bucket,delete:async()=>true},URL,Date,Promise,Blob,Response}
 runInNewContext(galleryServiceWorker+";globalThis.testPersist=persistThumbnail;",context)
 for(let i=0;i<12;i++)await context.testPersist(i.toString(16).padStart(64,"0"),{type:"opaque"},0,undefined,false)
 assert.equal(files.size,12)
 assert.equal(scans,1,"only the first write should enumerate an empty cache")
 for(let i=12;i<60;i++)await context.testPersist(i.toString(16).padStart(64,"0"),{type:"opaque"},0,undefined,false)
 assert.equal(files.size,48,"opaque thumbnails must remain bounded by the existing cap")
 assert.ok(scans<20,"cache enumeration should be occasional before capacity")
})