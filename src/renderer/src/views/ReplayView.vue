<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { FolderOpened, VideoPlay, VideoPause, Download, Aim, Delete } from '@element-plus/icons-vue'
import type { PlaybackInfo, PlaybackFrame } from '../../../shared/playback'
import type { CrtRunConfig, PointWindowMode, TrajectoryLinkPolicy } from '../../../shared/injectorConfig'
import { InjectorCRT } from '../injectorCRT'
import { autoVoltsPerDiv, defaultScopeDisplay, TIME_DIV_SECONDS, VOLTS_DIV } from '../scopeDisplay'
import { replayProfile, restorePoint, restoreTime, readAppearance, fitPoint, panPoint, clamp } from '../replayDisplay'
import type { ReplayGate } from '../replayDisplay'
import { selectMappedChannel } from '../../../shared/channelMapping'
import type { ChannelRole } from '../../../shared/channelMapping'

const props = defineProps<{ disabled: boolean }>()
const emit = defineEmits<{ 'export-range': [range: {input:string,start:number,count:number,mask:number}] }>()
const info = ref<PlaybackInfo | null>(null), pathText = ref(''), error = ref('')
const opening = ref(false), busy = ref(false), playing = ref(false)
const mode = ref<'overlay'|'stack'|'xy'|'injector'>('overlay')
const position = ref(0), displayed = ref(0), speed = ref(1), windowSeconds = ref(.1)
const frame = ref<PlaybackFrame | null>(null)
const loop = ref(false), markA = ref(0), markB = ref(0)
const xyProfile=reactive(replayProfile()), injectorProfile=reactive(replayProfile(true))
const profile=computed(()=>mode.value==='injector'?injectorProfile:xyProfile)
const appearance=computed(()=>profile.value.appearance)
const crtMode=computed({get:()=>profile.value.renderMode,set:v=>{profile.value.renderMode=v}})
const gate=computed<ReplayGate>({get:()=>injectorProfile.gate,set:v=>{injectorProfile.gate=v}})
const tau=computed({get:()=>profile.value.tau,set:v=>{profile.value.tau=v}})
const dwell=computed({get:()=>profile.value.dwell,set:v=>{profile.value.dwell=v}})
const glow=computed({get:()=>profile.value.glow,set:v=>{profile.value.glow=v}})
const linkPolicy=computed<TrajectoryLinkPolicy>({get:()=>profile.value.linkPolicy,set:v=>{profile.value.linkPolicy=v}})
const antialias=computed({get:()=>profile.value.antialias,set:v=>{profile.value.antialias=v}})
const visibilityFloor=computed({get:()=>profile.value.visibilityFloor,set:v=>{profile.value.visibilityFloor=v}})
const timeSettings=reactive(defaultScopeDisplay())
const grid=computed({get:()=>pointMode.value?profile.value.grid:timeSettings.showGrid,
  set:v=>{if(pointMode.value)profile.value.grid=v;else timeSettings.showGrid=v}})
const retention=computed<PointWindowMode>({get:()=>profile.value.retention,set:v=>{profile.value.retention=v}})
const pointLimit=computed({get:()=>profile.value.pointLimit,set:v=>{if(Number.isInteger(v))profile.value.pointLimit=clamp(v,1000,1000000)}})
const pointSeconds=computed({get:()=>profile.value.windowSeconds,set:v=>{if(Number.isFinite(v))profile.value.windowSeconds=clamp(v,.001,60)}})
const timeDivOptions=TIME_DIV_SECONDS.map(value=>({value,label:value===0?'窗口适配':value>=1?value+' s/div':value>=.001?value*1000+' ms/div':value*1000000+' μs/div'}))
const voltageDivOptions=VOLTS_DIV.map(value=>({value,label:value===0?'自动':value>=1?value+' V/div':value*1000+' mV/div'}))
const cleared=ref(false), dragPreview=reactive({x:0,y:0})
let drag: {id:number,x:number,y:number}|null=null

const canvas = ref<HTMLCanvasElement | null>(null)
const crt = new InjectorCRT()
const colors = ['#48c6e8','#f1b85d','#a58af7','#6add9a']
const channels = computed(() => [0,1,2,3].filter(ch => (info.value?.channel_mask ?? 0) & (1<<ch)))
const maxFrame = computed(() => Math.max(0,(info.value?.total_frames ?? 1)-1))
const pointMode = computed(() => mode.value==='xy'||mode.value==='injector')
const requestedCount=computed(()=>{
  const rate=info.value?.rate??1
  // Fixed visible point count searches a bounded raw history, even with TTL blanking.
  if(pointMode.value&&retention.value==='count')return mode.value==='xy'||gate.value==='raw'?pointLimit.value:1000000
  const seconds=pointMode.value?pointSeconds.value:(timeSettings.secondsPerDiv>0?10*timeSettings.secondsPerDiv:windowSeconds.value)
  return Math.max(1,Math.round(rate*seconds))
})
const windowCount=computed(()=>Math.min(1000000,requestedCount.value))
const capLimited=computed(()=>requestedCount.value>1000000)
const viewPosition=computed(()=>pointMode.value?position.value:Math.max(0,position.value-Math.round(windowCount.value*timeSettings.horizontalShiftDiv/10)))
const channelLabel = (ch:number) => 'CH'+(ch+1)+' · '+(info.value?.names[ch] ?? '')
const modes = computed(() => [
  {label:'叠加',value:'overlay'},{label:'分轨',value:'stack'},
  {label:'XY',value:'xy',disabled:channels.value.length<2},
  {label:'注入机',value:'injector',disabled:channels.value.length<3}
])
const time = (n:number) => {
  const s=n/(info.value?.rate || 1)
  const h=Math.floor(s/3600), m=Math.floor(s/60)%60, sec=s%60
  return String(h).padStart(2,'0')+':'+String(m).padStart(2,'0')+':'+sec.toFixed(3).padStart(6,'0')
}
let dead=false, serial=0, configSerial=0, rerender=false
let timer: ReturnType<typeof setTimeout> | undefined
let anchor=0, anchorTime=0
let resize: ResizeObserver | undefined
function stop() { playing.value=false; if(timer) clearTimeout(timer); timer=undefined }
function reanchor() { anchor=position.value; anchorTime=performance.now() }
function config(): CrtRunConfig | undefined {
  if(!pointMode.value) return undefined
  const xy=mode.value==='xy'
  return {...appearance.value, ttlDelaySamples:info.value?.trajectory_links?appearance.value.ttlDelaySamples:0,
    ttlMode:xy||gate.value==='raw'?'unverified':gate.value,
    debugCandidate:xy||gate.value==='raw'?'raw':'none',
    windowMode:retention.value, windowSeconds:pointSeconds.value, pointLimit:pointLimit.value,
    renderMode:crtMode.value, trajectoryTauSeconds:tau.value, trajectoryDwell:dwell.value,
    trajectoryLinkPolicy:linkPolicy.value, trajectoryAntialias:antialias.value, trajectoryVisibilityFloor:visibilityFloor.value,
    rasterWidth:800,rasterHeight:500}
}
function draw() {
  const el=canvas.value
  if(!el) return
  const bounds=el.getBoundingClientRect(), w=Math.max(1,bounds.width), h=Math.max(1,bounds.height)
  const dpr=Math.min(2,window.devicePixelRatio||1)
  const pw=Math.round(w*dpr), ph=Math.round(h*dpr)
  if(el.width!==pw||el.height!==ph){el.width=pw;el.height=ph}
  const ctx=el.getContext('2d')
  if(!ctx) return
  ctx.setTransform(dpr,0,0,dpr,0,0)
  ctx.fillStyle=pointMode.value&&appearance.value.background==='white'?'#fff':'#0a101a'
  ctx.fillRect(0,0,w,h)
  if(cleared.value)return
  if(!frame.value) {
    ctx.fillStyle='#91a9bb';ctx.font='13px sans-serif';ctx.textAlign='center'
    ctx.fillText(opening.value?'正在建立文件索引…':'打开录制文件开始回放',w/2,h/2)
    return
  }
  if(pointMode.value) {
    crt.paint(ctx,w,h,appearance.value,performance.now(),glow.value,antialias.value)
    if(grid.value) {
      const scale=Math.min(w/800,h/500), rw=800*scale,rh=500*scale,x=(w-rw)/2,y=(h-rh)/2
      ctx.strokeStyle=appearance.value.background==='white'?'rgba(40,70,60,.14)':'rgba(140,180,166,.12)'
      ctx.lineWidth=1;ctx.beginPath()
      for(let i=0;i<=10;i++){ctx.moveTo(x+rw*i/10,y);ctx.lineTo(x+rw*i/10,y+rh)}
      for(let i=0;i<=8;i++){ctx.moveTo(x,y+rh*i/8);ctx.lineTo(x+rw,y+rh*i/8)}
      ctx.stroke()
    }
    return
  }
  const data=frame.value.envelope
  if(!data) return
  const left=25, right=w-20, top=20,bottom=h-28
  const gw=Math.max(1,right-left),gh=Math.max(1,bottom-top)
  if(grid.value) {
    ctx.strokeStyle='#243344';ctx.lineWidth=1;ctx.beginPath()
    for(let i=0;i<=10;i++){ctx.moveTo(left+gw*i/10,top);ctx.lineTo(left+gw*i/10,bottom)}
    for(let i=0;i<=8;i++){ctx.moveTo(left,top+gh*i/8);ctx.lineTo(right,top+gh*i/8)}
    ctx.stroke()
  }
  const peak=(row:Array<[number,number]|null>,ch:number)=>row.reduce((v,e)=>e?Math.max(v,Math.abs(e[0]-timeSettings.centerVolts[ch]),Math.abs(e[1]-timeSettings.centerVolts[ch])):v,.0005)
  const combined=Math.max(.0005,...data.map((row,j)=>peak(row,channels.value[j])))
  data.forEach((row,j)=>{
    const stacked=mode.value==='stack', lanes=stacked?data.length:1,laneH=gh/lanes
    const laneTop=top+(stacked?j*laneH:0),center=laneTop+laneH/2
    const ch=channels.value[j], offset=timeSettings.centerVolts[ch]
    const div=timeSettings.voltsPerDiv[ch]||autoVoltsPerDiv(stacked?peak(row,ch):combined),scale=laneH/8/div
    ctx.save();ctx.beginPath();ctx.rect(left,laneTop,gw,laneH);ctx.clip()
    ctx.strokeStyle=colors[channels.value[j]];ctx.lineWidth=1.1;ctx.beginPath()
    row.forEach((e,k)=>{
      if(!e) return
      const x=left+(k+.5)*gw/row.length, y1=center-(e[0]-offset)*scale,y2=center-(e[1]-offset)*scale
      if(Math.abs(y1-y2)<.8){ctx.moveTo(left+k*gw/row.length,y1);ctx.lineTo(left+(k+1)*gw/row.length,y1)}
      else {ctx.moveTo(x,y1);ctx.lineTo(x,y2)}
    });ctx.stroke();ctx.restore()
    ctx.fillStyle=colors[channels.value[j]];ctx.font='11px sans-serif';ctx.textAlign='left'
    ctx.fillText(channelLabel(channels.value[j])+'  '+div.toPrecision(3)+' V/div',left+6,laneTop+13+(stacked?0:j*14))
  })
  ctx.font='11px monospace';ctx.fillStyle='#9aafc6';ctx.textAlign='left'
  ctx.fillText(time(frame.value.start_index),left,h-9)
  ctx.textAlign='right';ctx.fillText(time(frame.value.position),right,h-9)
}
async function request() {
  if(dead||!info.value||opening.value){return}
  if(busy.value){rerender=true;return}
  const id=serial, generation=configSerial, target=position.value, viewTarget=viewPosition.value
  busy.value=true;rerender=false
  try {
    const result=await window.acquisition.playbackFrame({position:viewTarget,count:windowCount.value,crt:config()})
    if(dead||id!==serial||generation!==configSerial) return
    if(result.density) {
      crt.reset()
      if(!crt.ingestDensity({...result.density,data:result.density.data_base64},appearance.value))
        throw new Error('CRT 回放数据格式错误')
    }
    frame.value=result;displayed.value=target;cleared.value=false;error.value='';draw()
  } catch(e) {
    if(!dead&&id===serial){error.value=String(e);stop()}
  } finally {
    if(id===serial){
      busy.value=false
      if(rerender&&!dead){rerender=false;void request()}
    }
  }
}
function tick() {
  if(!playing.value||dead||!info.value)return
  const end=loop.value?markB.value:maxFrame.value
  const start=loop.value?markA.value:0
  let target=Math.floor(anchor+(performance.now()-anchorTime)/1000*info.value.rate*speed.value)
  if(target>end) {
    if(loop.value&&end>start){target=start+((target-start)%(end-start+1));position.value=target;reanchor()}
    else {position.value=end;stop();void request();return}
  }
  position.value=Math.max(start,Math.min(end,target))
  if(!busy.value)void request()
  timer=setTimeout(tick,125)
}
function toggle(){
  if(playing.value){stop();seek(displayed.value);return}
  if(!info.value)return
  if(loop.value&&markB.value<=markA.value){error.value='B 点必须大于 A 点';return}
  const end=loop.value?markB.value:maxFrame.value
  if(position.value>=end|| (loop.value&&position.value<markA.value)) position.value=loop.value?markA.value:0
  playing.value=true;reanchor();tick()
}
function seek(n:number) {
  if(!info.value||!Number.isFinite(n))return
  position.value=Math.max(0,Math.min(maxFrame.value,Math.round(n)))
  ++configSerial
  if(playing.value)reanchor()
  void request()
}
function mark(which:'a'|'b') {
  if(which==='a')markA.value=Math.min(position.value,markB.value)
  else markB.value=Math.max(position.value,markA.value)
}
async function open(directory:boolean) {
  if(props.disabled||opening.value)return
  const input=directory?await window.acquisition.chooseDirectory():await window.acquisition.chooseReplay()
  if(!input||dead)return
  stop();const id=++serial
  info.value=null;frame.value=null;busy.value=false;opening.value=true;error.value='';pathText.value=input;draw()
  try{
    const opened=await window.acquisition.openPlayback(input)
    if(dead||id!==serial)return
    info.value=opened;position.value=displayed.value=0;markA.value=0;markB.value=maxFrame.value
    normalizeChannels(xyProfile.appearance,false);normalizeChannels(injectorProfile.appearance,true)
    if(!channels.value.includes(timeSettings.adjustChannel))timeSettings.adjustChannel=channels.value[0]??0
    if(channels.value.length<2||(mode.value==='injector'&&channels.value.length<3))mode.value='overlay'
    cleared.value=false
    gate.value='unverified';opening.value=false;await request()
  }catch(e){if(!dead&&id===serial)error.value=String(e)}
  finally{if(id===serial){opening.value=false;draw()}}
}
async function close(){
  stop();++serial;opening.value=false;busy.value=false;info.value=null;frame.value=null;pathText.value='';cleared.value=false;crt.reset();draw()
  try{await window.acquisition.closePlayback()}catch(e){if(!dead)error.value=String(e)}
}
function exportRange(){
  if(!info.value||info.value.source!=='zwraw')return
  const range={input:info.value.path,start:markA.value,count:markB.value-markA.value+1,mask:info.value.channel_mask}
  void close().then(()=>{if(!dead)emit('export-range',range)})
}
function normalizeChannels(a: typeof xyProfile.appearance,injector:boolean) {
  const ids=channels.value
  if(!ids.includes(a.xChannel))a.xChannel=ids[0]??0
  if(!ids.includes(a.yChannel)||a.yChannel===a.xChannel)a.yChannel=ids.find(x=>x!==a.xChannel)??1
  if(injector&&(!ids.includes(a.ttlChannel)||a.ttlChannel===a.xChannel||a.ttlChannel===a.yChannel))
    a.ttlChannel=ids.find(x=>x!==a.xChannel&&x!==a.yChannel)??2
  if(!info.value?.trajectory_links)a.ttlDelaySamples=0
}
function selectChannel(role:ChannelRole,value:unknown) {
  if(!info.value||opening.value)return
  const next=selectMappedChannel(appearance.value,role,value,channels.value,mode.value==='injector')
  if(!next)return
  // Vue batches the geometry watcher; the backend only sees the complete mapping.
  Object.assign(appearance.value,next)
}
function swapXY() {
  selectChannel('xChannel',appearance.value.yChannel)
}
function mappingLabel(role:ChannelRole,ch:number) {
  const roles:ChannelRole[]=mode.value==='injector'?['xChannel','yChannel','ttlChannel']:['xChannel','yChannel']
  const owner=roles.find(r=>r!==role&&appearance.value[r]===ch)
  const names={xChannel:'X',yChannel:'Y',ttlChannel:'TTLB'}
  return channelLabel(ch)+(owner?' · 交换 '+names[owner]:'')
}
function loadCalibration() {
  if(!info.value?.calibration)return
  readAppearance(injectorProfile.appearance,info.value.calibration)
  normalizeChannels(injectorProfile.appearance,true)
  // Display geometry can be restored, but recorded user-selected TTL is not verified.
  injectorProfile.gate='unverified'
  if(channels.value.length>=3)mode.value='injector'
}
function autoFit() {
  if(pointMode.value){
    const b=frame.value?.density?.bounds
    if(!b||!fitPoint(appearance.value,b)){error.value='暂无有效点可自动适配';return}
  } else {
    timeSettings.secondsPerDiv=0;timeSettings.horizontalShiftDiv=0
    timeSettings.voltsPerDiv=[0,0,0,0];timeSettings.centerVolts=[0,0,0,0]
  }
}
function resetDisplay(){
  if(pointMode.value){
    const old=appearance.value, fresh=replayProfile(mode.value==='injector')
    fresh.appearance.xChannel=old.xChannel;fresh.appearance.yChannel=old.yChannel
    fresh.appearance.ttlChannel=old.ttlChannel
    Object.assign(profile.value,fresh)
  }else{Object.assign(timeSettings,defaultScopeDisplay());timeSettings.adjustChannel=channels.value[0]??0;windowSeconds.value=.1}
}
function clearDisplay(){stop();++configSerial;rerender=false;frame.value=null;crt.reset();cleared.value=true;draw()}
function zoom(factor:number,axis:'both'|'x'|'y'='both'){
  const a=appearance.value
  if(axis!=='y')a.pixelsPerVX=clamp(Math.round(a.pixelsPerVX*factor),1,2000)
  if(axis!=='x')a.pixelsPerVY=clamp(Math.round(a.pixelsPerVY*factor),1,2000)
}
function wheel(e:WheelEvent){
  if(!info.value)return
  e.preventDefault()
  const d=e.deltaY||e.deltaX
  if(!d)return
  if(pointMode.value){zoom(d<0?1.15:1/1.15,e.shiftKey?'x':e.ctrlKey?'y':'both');return}
  if(e.shiftKey){timeSettings.horizontalShiftDiv=clamp(timeSettings.horizontalShiftDiv+(d>0?1:-1),0,50);return}
  const current=timeSettings.secondsPerDiv||windowSeconds.value/10
  const options=TIME_DIV_SECONDS.filter(x=>x>0)
  const next=d>0?options.find(x=>x>current):[...options].reverse().find(x=>x<current)
  timeSettings.secondsPerDiv=next??(d>0?options[options.length-1]:options[0])
}
function dragStart(e:PointerEvent){
  if(!pointMode.value||!info.value||e.button!==0)return
  drag={id:e.pointerId,x:e.clientX,y:e.clientY}
  canvas.value?.setPointerCapture(e.pointerId)
}
function dragMove(e:PointerEvent){
  if(drag?.id!==e.pointerId)return
  dragPreview.x=e.clientX-drag.x;dragPreview.y=e.clientY-drag.y
}
function dragCancel(){drag=null;dragPreview.x=dragPreview.y=0}
function dragEnd(e:PointerEvent){
  if(drag?.id!==e.pointerId)return
  const dx=dragPreview.x,dy=dragPreview.y,b=canvas.value?.getBoundingClientRect()
  dragCancel()
  if(b&&Math.abs(dx)+Math.abs(dy)>2){const s=Math.min(b.width/800,b.height/500)||1;panPoint(appearance.value,dx/s,dy/s)}
}
function keydown(e:KeyboardEvent){
  const tag=(e.target as HTMLElement|null)?.tagName
  if(!info.value||['INPUT','TEXTAREA','SELECT','BUTTON'].includes(tag??'')||(e.target as HTMLElement|null)?.isContentEditable)return
  if(e.code==='Space'){e.preventDefault();toggle()}
  else if(e.code==='KeyA')autoFit()
  else if(e.code==='KeyG')grid.value=!grid.value
}
watch(mode,()=>{dragCancel();frame.value=null;crt.reset();draw()})
const geometryKey=computed(()=>JSON.stringify([mode.value,windowSeconds.value,windowCount.value,
  timeSettings.secondsPerDiv,timeSettings.horizontalShiftDiv,
  crtMode.value,gate.value,tau.value,dwell.value,linkPolicy.value,antialias.value,visibilityFloor.value,retention.value,pointLimit.value,pointSeconds.value,
  appearance.value.xChannel,appearance.value.yChannel,appearance.value.ttlChannel,
  appearance.value.ttlThresholdV,appearance.value.ttlDelaySamples,appearance.value.centerXV,appearance.value.centerYV,
  appearance.value.pixelsPerVX,appearance.value.pixelsPerVY,appearance.value.invertX,appearance.value.invertY]))
watch(geometryKey,()=>{++configSerial;void request()})
watch([()=>appearance.value.brightness,()=>appearance.value.pointSizePx,()=>appearance.value.background,
  ()=>appearance.value.persistenceSeconds,grid,glow,timeSettings],draw,{deep:true})
try{
  const saved=JSON.parse(localStorage.getItem('wave-collector-replay-display-v1')||'{}')
  restorePoint(xyProfile,saved.xy);restorePoint(injectorProfile,saved.injector)
  Object.assign(timeSettings,restoreTime(saved.time))
  if(typeof saved.windowSeconds==='number'&&saved.windowSeconds>=.001&&saved.windowSeconds<=60)windowSeconds.value=saved.windowSeconds
}catch{/* Ignore invalid saved display settings */}
watch([xyProfile,injectorProfile,timeSettings,windowSeconds],()=>{
  try{localStorage.setItem('wave-collector-replay-display-v1',JSON.stringify({
    xy:{...xyProfile,gate:'unverified'},injector:{...injectorProfile,gate:'unverified'},time:timeSettings,windowSeconds:windowSeconds.value
  }))}catch{/* Storage unavailable */}
},{deep:true})
watch(speed,()=>{if(playing.value)reanchor()})
watch(()=>props.disabled,v=>{if(v)void close()})
onMounted(async()=>{await nextTick();if(dead)return;resize=new ResizeObserver(draw);if(canvas.value)resize.observe(canvas.value);window.addEventListener('keydown',keydown);draw()})
onBeforeUnmount(()=>{dead=true;stop();++serial;resize?.disconnect();window.removeEventListener('keydown',keydown);void window.acquisition?.closePlayback().catch(()=>{})})
</script>

<template>
  <div class="capture-layout playback-layout">
    <div class="capture-main">
      <div v-if="error" class="inline-alert">{{ error }} <button aria-label="关闭错误" @click="error=''">×</button></div>
      <div v-if="disabled" class="inline-alert subtle">请先停止实时采集或旧版回放。</div>
      <section class="scope-surface">
        <div class="scope-toolbar">
          <div class="scope-label">录制波形</div>
          <div class="scope-toolbar-end"><el-button :icon="Aim" size="small" title="自动适配 (A)" :disabled="!info" @click="autoFit"/><el-button :icon="Delete" size="small" title="清屏" :disabled="!info" @click="clearDisplay"/>
          <el-segmented v-model="mode" :options="modes" :disabled="!info" size="small" /></div>
        </div>
        <div class="scope-viewport" :class="{'point-viewport':pointMode}">
          <canvas ref="canvas" class="scope-canvas" :class="{'point-canvas':pointMode}"
            :style="pointMode?{transform:'translate('+dragPreview.x+'px,'+dragPreview.y+'px)'}:undefined"
            :title="pointMode?'拖动平移 · 滚轮缩放 · Shift/Ctrl 单轴缩放':'滚轮时基 · Shift+滚轮时间偏移'"
            @wheel="wheel" @pointerdown="dragStart" @pointermove="dragMove" @pointerup="dragEnd" @pointercancel="dragCancel" @lostpointercapture="dragCancel"></canvas>
          <div v-if="pointMode" class="crt-control-pad">
            <button title="左移" @click="panPoint(appearance,-48,0)">←</button><button title="上移" @click="panPoint(appearance,0,-48)">↑</button>
            <button title="下移" @click="panPoint(appearance,0,48)">↓</button><button title="右移" @click="panPoint(appearance,48,0)">→</button>
            <button title="放大" @click="zoom(1.25)">＋</button><button title="缩小" @click="zoom(.8)">－</button>
            <button title="中心回零" @click="appearance.centerXV=0;appearance.centerYV=0">⌖</button>
          </div>
        </div>
        <div class="scope-foot"><span>{{ frame ? (pointMode?(frame.density?.retained_points??0).toLocaleString()+' 有效点 / '+frame.frames.toLocaleString()+' 原始帧':frame.frames.toLocaleString()+' 帧 / 窗口') : cleared?'已清屏':'未加载' }}</span><span>{{ busy?'正在读取':playing?'播放中':'暂停' }}</span><span v-if="capLimited||(pointMode&&retention==='count'&&frame?.frames===1000000&&(frame.density?.retained_points??0)<pointLimit)">窗口受百万帧读取上限约束</span></div>
      </section>
      <section class="playback-transport">
        <div class="playback-clock"><strong>{{ time(displayed) }}</strong><span>{{ time(maxFrame) }} · 标称采样时间</span></div>
        <el-slider :model-value="position" :max="Math.max(1,maxFrame)" :step="1" :disabled="!info"
          :format-tooltip="time" @input="(v: unknown)=>seek(Number(v))" />
        <div class="playback-controls">
          <el-button :disabled="!info" @click="stop();seek(0)">首帧</el-button>
          <el-button :disabled="!info" @click="stop();seek(position-1)">−1 帧</el-button>
          <el-button type="primary" :icon="playing?VideoPause:VideoPlay" :disabled="!info" @click="toggle">{{ playing?'暂停':'播放' }}</el-button>
          <el-button :disabled="!info" @click="stop();seek(position+1)">+1 帧</el-button>
          <el-button :disabled="!info" @click="stop();seek(maxFrame)">末帧</el-button>
          <el-select v-model="speed" size="small" style="width:88px" aria-label="播放倍速">
            <el-option v-for="n in [.1,.25,.5,1,2,4,8,16]" :key="n" :value="n" :label="n+'×'" />
          </el-select>
        </div>
        <div class="playback-controls">
          <el-button size="small" :disabled="!info" @click="mark('a')">设 A</el-button>
          <el-input-number v-model="markA" :min="0" :max="markB" :step="1" :precision="0" size="small" :disabled="!info" />
          <el-button size="small" :disabled="!info" @click="mark('b')">设 B</el-button>
          <el-input-number v-model="markB" :min="markA" :max="maxFrame" :step="1" :precision="0" size="small" :disabled="!info" />
          <el-checkbox v-model="loop" :disabled="!info">区间循环</el-checkbox>
        </div>
      </section>
    </div>
    <aside class="control-aside">
      <div class="control-scroll">
        <section class="settings-group">
          <h2>录制文件</h2>
          <div class="playback-controls">
            <el-button :icon="FolderOpened" :disabled="disabled||opening" @click="open(false)">打开文件</el-button>
            <el-button :disabled="disabled||opening" @click="open(true)">会话目录</el-button>
            <el-button :disabled="!info&&!opening" @click="close">关闭</el-button>
          </div>
          <p class="playback-path" :title="pathText">{{ pathText||'支持 .zwraw、CSV、完整录制目录' }}</p>
          <dl v-if="info" class="playback-info">
            <dt>采样率</dt><dd>{{ (info.rate/1000000).toPrecision(4) }} MSa/s</dd>
            <dt>总帧数</dt><dd>{{ info.total_frames.toLocaleString() }}</dd>
            <dt>通道</dt><dd>{{ channels.map(ch=>'CH'+(ch+1)).join(' / ') }}</dd>
            <dt>分段 / 大小</dt><dd>{{ info.segments }} / {{ (info.bytes/1000000000).toFixed(3) }} GB</dd>
            <dt>采集窗口索引</dt><dd>{{ info.capture_index?'有':'无' }}</dd>
          </dl>
          <small v-if="info&&!info.trajectory_links">缺少可信采集窗口：严格模式仅绘点；自适应/连续模式可能近似连线，不证明硬件连续。</small>
        </section>
        <section class="settings-group">
          <h2>回放定位</h2>
          <div class="field"><label>采样帧序号（从 0 开始）</label><el-input-number :model-value="position" :min="0" :max="maxFrame" :precision="0" :disabled="!info" @change="(v: unknown)=>seek(Number(v))" controls-position="right"/></div>
        </section>
        <section v-if="!pointMode" class="settings-group">
          <div class="group-heading"><h2>示波显示</h2><el-button link size="small" @click="autoFit">自动适配</el-button><el-button link size="small" @click="resetDisplay">恢复默认</el-button></div>
          <div class="numeric-fields">
            <div class="field"><label>时基</label><el-select v-model="timeSettings.secondsPerDiv"><el-option v-for="entry in timeDivOptions" :key="entry.value" :value="entry.value" :label="entry.label"/></el-select></div>
            <div class="field"><label>时间偏移 (格)</label><el-input-number v-model="timeSettings.horizontalShiftDiv" :min="0" :max="50" :step="1" controls-position="right"/></div>
          </div>
          <div v-if="!timeSettings.secondsPerDiv" class="field"><label>显示窗口 (s)</label><el-input-number v-model="windowSeconds" :min=".001" :max="60" :step=".05" :precision="3" controls-position="right"/></div>
          <div class="numeric-fields">
            <div class="field"><label>通道</label><el-select v-model="timeSettings.adjustChannel"><el-option v-for="ch in channels" :key="ch" :value="ch" :label="channelLabel(ch)"/></el-select></div>
            <div class="field"><label>显示 V/格</label><el-select v-model="timeSettings.voltsPerDiv[timeSettings.adjustChannel]"><el-option v-for="entry in voltageDivOptions" :key="entry.value" :value="entry.value" :label="entry.label"/></el-select></div>
          </div>
          <div class="field"><label>垂直位置 (V)</label><el-input-number v-model="timeSettings.centerVolts[timeSettings.adjustChannel]" :min="-100" :max="100" :step=".05" :precision="3" controls-position="right"/></div>
          <div class="scope-switches"><label><span>网格</span><el-switch v-model="grid" size="small"/></label><el-button link size="small" :disabled="!playing" @click="stop();seek(displayed)">冻结画面</el-button></div>
        </section>
        <section v-if="pointMode" class="settings-group">
          <div class="group-heading"><h2>轨迹显示</h2><el-button link size="small" @click="autoFit">自动适配</el-button><el-button link size="small" @click="resetDisplay">恢复默认</el-button></div>
          <el-button v-if="mode==='injector'&&info?.calibration" size="small" @click="loadCalibration">读取录制标定</el-button>
          <div class="field"><label>保留方式</label><el-segmented v-model="retention" block :options="[{label:'点数',value:'count'},{label:'时间',value:'time'},{label:'余辉',value:'phosphor'}]"/></div>
          <div class="field"><label>点数上限</label><el-input-number v-model="pointLimit" :min="1000" :max="1000000" :step="10000" :precision="0" controls-position="right"/>
            <el-slider v-model="pointLimit" :min="1000" :max="1000000" :step="1000" :show-tooltip="false"/></div>
          <div v-if="retention!=='count'" class="field"><label>保留时间 (s)</label><el-input-number v-model="pointSeconds" :min=".001" :max="60" :step=".05" :precision="3" controls-position="right"/></div>
          <div v-if="retention==='phosphor'&&crtMode==='points'" class="field"><label>余辉衰减 (s)</label><el-input-number v-model="appearance.persistenceSeconds" :min=".02" :max="15" :step=".05" :precision="2"/></div>
          <div class="scope-switches"><label><span>网格</span><el-switch v-model="grid" size="small"/></label><el-button link size="small" :disabled="!playing" @click="stop();seek(displayed)">冻结画面</el-button></div>
          <div class="field"><label>渲染方式</label><el-segmented v-model="crtMode" block :options="[{label:'点云',value:'points'},{label:'CRT 轨迹',value:'trajectory'}]"/></div>
          <div class="numeric-fields">
            <div class="field"><label>X 通道</label><el-select :model-value="appearance.xChannel" :disabled="!info||opening" @update:model-value="(v: unknown)=>selectChannel('xChannel',v)"><el-option v-for="ch in channels" :key="ch" :value="ch" :label="mappingLabel('xChannel',ch)"/></el-select></div>
            <div class="field"><label>Y 通道</label><el-select :model-value="appearance.yChannel" :disabled="!info||opening" @update:model-value="(v: unknown)=>selectChannel('yChannel',v)"><el-option v-for="ch in channels" :key="ch" :value="ch" :label="mappingLabel('yChannel',ch)"/></el-select></div>
          </div>
          <div class="playback-controls"><el-button size="small" :disabled="!info||opening||channels.length<2" @click="swapXY">互换 X/Y</el-button></div>
          <small>选择已占用的录制通道时，自动互换对应通道角色。</small>
          <template v-if="mode==='injector'">
            <div class="field"><label>TTLB 通道</label><el-select :model-value="appearance.ttlChannel" :disabled="!info||opening" @update:model-value="(v: unknown)=>selectChannel('ttlChannel',v)"><el-option v-for="ch in channels" :key="ch" :value="ch" :label="mappingLabel('ttlChannel',ch)"/></el-select></div>
            <div class="field"><label>TTL 门控（需现场确认）</label><el-select v-model="gate"><el-option label="未校验（不显示）" value="unverified"/><el-option label="高电平有效" value="active_high"/><el-option label="低电平有效" value="active_low"/><el-option label="不筛选（调试）" value="raw"/></el-select></div>
            <div class="field"><label>TTL 阈值 (V)</label><el-input-number v-model="appearance.ttlThresholdV" :min="-100" :max="100" :step=".1"/></div>
            <div class="field"><label>TTL 延时（样本）</label><el-input-number v-model="appearance.ttlDelaySamples" :min="-2048" :max="2048" :precision="0" :disabled="!info?.trajectory_links"/></div>
          </template>
          <div class="numeric-fields">
            <div class="field"><label>X 中心 (V)</label><el-input-number v-model="appearance.centerXV" :min="-100" :max="100" :step=".05" :precision="3"/></div>
            <div class="field"><label>Y 中心 (V)</label><el-input-number v-model="appearance.centerYV" :min="-100" :max="100" :step=".05" :precision="3"/></div>
            <div class="field"><label>X 比例 (px/V)</label><el-input-number v-model="appearance.pixelsPerVX" :min="1" :max="2000" :step="10"/></div>
            <div class="field"><label>Y 比例 (px/V)</label><el-input-number v-model="appearance.pixelsPerVY" :min="1" :max="2000" :step="10"/></div>
            <div class="field"><label>亮度</label><el-input-number v-model="appearance.brightness" :min=".2" :max="3" :step=".1"/></div>
            <div class="field"><label>光斑 (px)</label><el-input-number v-model="appearance.pointSizePx" :min="1" :max="5" :precision="0"/></div>
          </div>
          <template v-if="crtMode==='trajectory'">
            <div class="field"><label>轨迹连接策略</label><el-select v-model="linkPolicy">
              <el-option label="严格 · 已知采集块" value="strict"/><el-option label="自适应 · 电压变化" value="adaptive"/><el-option label="连续 · 近似连接" value="continuous"/>
            </el-select></div>
            <small v-if="linkPolicy!=='strict'&&!info?.trajectory_links">近似重建（可能存在未记录的硬件断点）</small>
            <small v-if="frame?.density">绘制 {{ (frame.density.trajectory_drawn_links??0).toLocaleString() }} 段 · 近似 {{ (frame.density.trajectory_approximate_links??0).toLocaleString() }} · 消隐续接 {{ (frame.density.trajectory_bridged_links??0).toLocaleString() }} · 跳过 {{ (frame.density.trajectory_skipped_links??0).toLocaleString() }}</small>
            <div class="scope-switches"><label><span>抗锯齿</span><el-switch v-model="antialias" size="small"/></label><label><span>最低亮度</span><el-switch v-model="visibilityFloor" size="small"/></label></div>
          </template>
          <div v-if="crtMode==='trajectory'" class="field"><label>荧光余辉 (s)</label><el-input-number v-model="tau" :min=".02" :max="15" :step=".05" :precision="2"/></div>
          <div class="scope-switches"><label><span>X 反向</span><el-switch v-model="appearance.invertX" size="small"/></label><label><span>Y 反向</span><el-switch v-model="appearance.invertY" size="small"/></label></div>
          <div v-if="crtMode==='trajectory'" class="scope-switches"><label><span>驻留亮度</span><el-switch v-model="dwell" size="small"/></label><label><span>光晕</span><el-switch v-model="glow" size="small"/></label></div>
          <div class="field"><label>背景</label><el-segmented v-model="appearance.background" block :options="[{label:'深色',value:'dark'},{label:'白色',value:'white'}]"/></div>
        </section>
        <section class="settings-group"><el-button :icon="Download" :disabled="!info||info.source!=='zwraw'" @click="exportRange">导出 A/B 区间</el-button></section>
      </div>
    </aside>
  </div>
</template>
