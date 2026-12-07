// Real Chromium smoke test for the production batch-selection UI and its
// explicit download queue. No private files or Cloudflare access.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {pathToFileURL} from "node:url"
import {spawnSync} from "node:child_process"
import {galleryJs,galleryCss} from "../src/backend/server/gallery-ui.ts"
const chrome=[process.env.CHROME_BIN,"/usr/bin/google-chrome","/usr/bin/google-chrome-stable","/usr/bin/chromium","/usr/bin/chromium-browser"].find(p=>p&&fs.existsSync(p))
if(!chrome)throw Error("Chrome/Chromium required")
const a=galleryJs.indexOf("// Batch selection works"),b=galleryJs.indexOf("let galleryInstallPrompt=",a)
if(a<0||b<=a)throw Error("Production selector block missing")
const fixture=[
 '"use strict";',
 'const $=id=>document.getElementById(id);',
 'const el=(tag,cls)=>{const n=document.createElement(tag);n.className=cls||"";return n};',
 'const memPageItems=["a","b","c","d"].map(id=>({id,name:id+".jpg",full_path:"/album/"+id+".jpg"}));',
 'let albumMode=true,memActive=true,memFolderActive=false;',
 'const resetTimelinePaging=()=>{},schedule=()=>{};',
 'const resolveMediaLink=async(f,p,signal)=>{if(signal.aborted)throw Error("aborted");window.linkCalls.push(f.id);return "https://cdn.test.invalid/"+f.id};',
 'window.linkCalls=[];window.launched=[];window.scrollTo=()=>{};'
].join("\n");
const assertions=[
 'const verify=(v,m)=>{if(!v)throw Error(m)},delay=ms=>new Promise(r=>setTimeout(r,ms));',
 'const pointer=(target,type,id,kind,x,y)=>target.dispatchEvent(new PointerEvent(type,{pointerId:id,pointerType:kind,button:0,buttons:type==="pointerup"?0:1,clientX:x,clientY:y,bubbles:true,cancelable:true}));',
 'bulkLaunchDownload=(url,name)=>window.launched.push({url,name});',
 'const root=$("timelineGrid");',
 'for(const f of memPageItems){',
 ' const tile=el("button","timelinetile");tile.dataset.bulkId=f.id;tile.textContent=f.id;',
 ' tile.style.cssText="position:absolute;top:150px;left:"+([..."abcd"].indexOf(f.id)*96+16)+"px;width:88px;height:100px;";',
 ' tile.onclick=()=>{if(bulkMode&&Date.now()>bulkClickBlockUntil)bulkToggle(f.id)};',
 ' root.append(tile)',
 '}',
 '(async()=>{',
 ' $("bulkOpen").click();',
 ' verify(bulkMode&&!$("bulkPicker").hidden,"enter");',
 ' verify($("bulkCount").textContent.includes("已加载 4"),"count");',
 ' const r=$("bulkPicker").getBoundingClientRect();verify(r.width>=innerWidth-1&&r.height>=innerHeight-1,"fullscreen overlay");',
 ' verify(window.linkCalls.length===0,"selection has zero download requests");',
 ' const tiles=[...root.querySelectorAll(".timelinetile")];tiles[0].click();',
 ' verify(bulkSelectedIds.has("a")&&bulkSelectedIds.size===1,"click toggles");',
 ' const start=tiles[1].getBoundingClientRect(),end=tiles[3].getBoundingClientRect();',
 ' pointer(tiles[1],"pointerdown",1,"mouse",start.left+10,start.top+10);',
 ' pointer(document,"pointermove",1,"mouse",end.left+10,end.top+10);',
 ' pointer(document,"pointerup",1,"mouse",end.left+10,end.top+10);',
 ' verify(bulkSelectedIds.size===4,"mouse drag range");',
 ' $("bulkClear").click();verify(bulkSelectedIds.size===0,"clear");',
 ' const t=tiles[1].getBoundingClientRect(),u=tiles[2].getBoundingClientRect();',
 ' pointer(tiles[1],"pointerdown",2,"touch",t.left+10,t.top+10);await delay(280);',
 ' pointer(document,"pointermove",2,"touch",u.left+10,u.top+10);',
 ' pointer(document,"pointerup",2,"touch",u.left+10,u.top+10);',
 ' verify(bulkSelectedIds.has("b")&&bulkSelectedIds.has("c")&&bulkSelectedIds.size===2,"long press touch drag");',
 ' $("bulkAll").click();verify(bulkSelectedIds.size===4,"all loaded");',
 ' verify(window.linkCalls.length===0&&window.launched.length===0,"no downloads before click");',
 ' $("bulkStart").click();for(let i=0;i<90&&bulkBusy;i++)await delay(100);',
 ' verify(!bulkBusy,"queue completed");',
 ' verify(window.linkCalls.join(",")==="a,b,c,d","ordered on-demand resolution");',
 ' verify(window.launched.length===4,"four direct download requests");',
 ' verify(bulkSelectedIds.size===0,"no automatic duplicate");',
 ' document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true}));',
 ' verify(!bulkMode&&$("bulkPicker").hidden,"Escape exits");',
 ' document.body.setAttribute("data-bulk-test","pass");',
 '})().catch(e=>{document.body.setAttribute("data-bulk-test","fail");document.body.append(document.createTextNode(String(e.stack||e)))});'
].join("\n");
const html='<!doctype html><meta charset="utf-8"><style>'+galleryCss+'</style><body><header class="top"></header><div id="memorySection"></div><div id="albumFilterSlot"></div><div id="timelineGrid" style="position:relative;height:650px"></div><button id="timelineMore"></button><dialog id="preview"></dialog><button id="bulkOpen">批量下载</button><div id="bulkPicker" class="bulk-picker" hidden><div class="bulk-picker-top"><button id="bulkExit">取消</button><span id="bulkCount"></span></div><div class="bulk-picker-tip">滑动连选</div><div class="bulk-picker-bottom"><div class="bulk-picker-actions"><button id="bulkAll">全选已加载</button><button id="bulkClear">清空</button><button id="bulkStart">全部下载</button></div><p id="bulkMessage"></p></div></div><script>'+fixture+galleryJs.slice(a,b)+assertions+'</script></body>';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),"gallery-bulk-browser-"))
try{
 const file=path.join(dir,"test.html");fs.writeFileSync(file,html)
 const out=spawnSync(chrome,["--headless","--no-sandbox","--disable-dev-shm-usage","--disable-gpu","--no-first-run","--window-size=900,900","--user-data-dir="+path.join(dir,"profile"),"--virtual-time-budget=8500","--dump-dom",pathToFileURL(file).href],{encoding:"utf8",timeout:40000,maxBuffer:8*1024*1024})
 if(out.status!==0||!out.stdout.includes('data-bulk-test="pass"'))throw Error("Bulk browser test failed: "+out.stdout.slice(-1800)+"\n"+out.stderr.slice(-900))
 console.log("PASS: full-screen selection, mouse and touch drag, select-all-loaded, explicit download queue and Escape")
}finally{fs.rmSync(dir,{recursive:true,force:true})}
