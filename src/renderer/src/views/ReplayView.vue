<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { FolderOpened, VideoPlay, VideoPause, Download } from '@element-plus/icons-vue'
import type { PlaybackInfo, PlaybackFrame } from '../../../shared/playback'
import type { CrtRunConfig } from '../../../shared/injectorConfig'
import { InjectorCRT, injectorDefaults } from '../injectorCRT'
import { autoVoltsPerDiv } from '../scopeDisplay'

const props = defineProps<{ disabled: boolean }>()
const emit = defineEmits<{ 'export-range': [range: {input:string,start:number,count:number,mask:number}] }>()
const info = ref<PlaybackInfo | null>(null), pathText = ref(''), error = ref('')
const opening = ref(false), busy = ref(false), playing = ref(false)
const mode = ref<'overlay'|'stack'|'xy'|'injector'>('overlay')
const position = ref(0), displayed = ref(0), speed = ref(1), windowSeconds = ref(.1)
const frame = ref<PlaybackFrame | null>(null)
const loop = ref(false), markA = ref(0), markB = ref(0)
const crtMode = ref<'points'|'trajectory'>('points')
const gate = ref<'unverified'|'active_high'|'active_low'|'raw'>('unverified')
const appearance = reactive({...injectorDefaults, persistenceSeconds:.2})
const tau = ref(.2), dwell = ref(true), glow = ref(true), grid = ref(true)
const timeVoltsDiv = ref(0)
const canvas = ref<HTMLCanvasElement | null>(null)
const crt = new InjectorCRT()
const colors = ['#48c6e8','#f1b85d','#a58af7','#6add9a']
const channels = computed(() => [0,1,2,3].filter(ch => (info.value?.channel_mask ?? 0) & (1<<ch)))
const maxFrame = computed(() => Math.max(0,(info.value?.total_frames ?? 1)-1))
const pointMode = computed(() => mode.value==='xy'||mode.value==='injector')
const windowCount = computed(() => Math.max(1, Math.min(1000000, Math.round((info.value?.rate ?? 1)*windowSeconds.value))))
const capLimited = computed(() => Boolean(info.value && info.value.rate*windowSeconds.value>1000000))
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
  return {...appearance, ttlMode:xy||gate.value==='raw'?'unverified':gate.value,
    debugCandidate:xy||gate.value==='raw'?'raw':'none',
    windowMode:'time', windowSeconds:windowSeconds.value, pointLimit:1000000,
    renderMode:crtMode.value, trajectoryTauSeconds:tau.value, trajectoryDwell:dwell.value,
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
  ctx.fillStyle=pointMode.value&&appearance.background==='white'?'#fff':'#0a101a'
  ctx.fillRect(0,0,w,h)
  if(!frame.value) {
    ctx.fillStyle='#91a9bb';ctx.font='13px sans-serif';ctx.textAlign='center'
    ctx.fillText(opening.value?'正在建立文件索引…':'打开录制文件开始回放',w/2,h/2)
    return
  }
  if(pointMode.value) {
    crt.paint(ctx,w,h,appearance,performance.now(),glow.value)
    if(grid.value) {
      const scale=Math.min(w/800,h/500), rw=800*scale,rh=500*scale,x=(w-rw)/2,y=(h-rh)/2
      ctx.strokeStyle=appearance.background==='white'?'rgba(40,70,60,.14)':'rgba(140,180,166,.12)'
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
  const peak=(row:Array<[number,number]|null>)=>row.reduce((v,e)=>e?Math.max(v,Math.abs(e[0]),Math.abs(e[1])):v,.0005)
  const combined=Math.max(.0005,...data.map(peak))
  data.forEach((row,j)=>{
    const stacked=mode.value==='stack', lanes=stacked?data.length:1,laneH=gh/lanes
    const laneTop=top+(stacked?j*laneH:0),center=laneTop+laneH/2
    const div=timeVoltsDiv.value||autoVoltsPerDiv(stacked?peak(row):combined),scale=laneH/8/div
    ctx.save();ctx.beginPath();ctx.rect(left,laneTop,gw,laneH);ctx.clip()
    ctx.strokeStyle=colors[channels.value[j]];ctx.lineWidth=1.1;ctx.beginPath()
    row.forEach((e,k)=>{
      if(!e) return
      const x=left+(k+.5)*gw/row.length, y1=center-e[0]*scale,y2=center-e[1]*scale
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
  const id=serial, generation=configSerial, target=position.value
  busy.value=true;rerender=false
  try {
    const result=await window.acquisition.playbackFrame({position:target,count:windowCount.value,crt:config()})
    if(dead||id!==serial||generation!==configSerial) return
    if(result.density) {
      crt.reset()
      if(!crt.ingestDensity({...result.density,data:result.density.data_base64},appearance))
        throw new Error('CRT 回放数据格式错误')
    }
    frame.value=result;displayed.value=result.position;error.value='';draw()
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
  if(playing.value){stop();position.value=displayed.value;void request();return}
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
    appearance.xChannel=channels.value[0]??0;appearance.yChannel=channels.value[1]??1;appearance.ttlChannel=channels.value[2]??2
    if(channels.value.length<2||(mode.value==='injector'&&channels.value.length<3))mode.value='overlay'
    gate.value='unverified';opening.value=false;await request()
  }catch(e){if(!dead&&id===serial)error.value=String(e)}
  finally{if(id===serial){opening.value=false;draw()}}
}
async function close(){
  stop();++serial;opening.value=false;busy.value=false;info.value=null;frame.value=null;pathText.value='';crt.reset();draw()
  try{await window.acquisition.closePlayback()}catch(e){if(!dead)error.value=String(e)}
}
function exportRange(){
  if(!info.value||info.value.source!=='zwraw')return
  const range={input:info.value.path,start:markA.value,count:markB.value-markA.value+1,mask:info.value.channel_mask}
  void close().then(()=>{if(!dead)emit('export-range',range)})
}
watch([mode,windowSeconds,crtMode,gate,tau,dwell,()=>appearance.xChannel,()=>appearance.yChannel,
  ()=>appearance.ttlChannel,()=>appearance.ttlThresholdV,()=>appearance.ttlDelaySamples,
  ()=>appearance.centerXV,()=>appearance.centerYV,()=>appearance.pixelsPerVX,()=>appearance.pixelsPerVY,
  ()=>appearance.invertX,()=>appearance.invertY],()=>{++configSerial;void request()})
watch([()=>appearance.brightness,()=>appearance.pointSizePx,()=>appearance.background,grid,glow,timeVoltsDiv],draw)
watch(speed,()=>{if(playing.value)reanchor()})
watch(()=>props.disabled,v=>{if(v)void close()})
onMounted(async()=>{await nextTick();resize=new ResizeObserver(draw);if(canvas.value)resize.observe(canvas.value);draw()})
onBeforeUnmount(()=>{dead=true;stop();++serial;resize?.disconnect();void window.acquisition?.closePlayback().catch(()=>{})})
</script>

<template>
  <div class="capture-layout playback-layout">
    <div class="capture-main">
      <div v-if="error" class="inline-alert">{{ error }} <button aria-label="关闭错误" @click="error=''">×</button></div>
      <div v-if="disabled" class="inline-alert subtle">请先停止实时采集或旧版回放。</div>
      <section class="scope-surface">
        <div class="scope-toolbar">
          <div class="scope-label">录制波形</div>
          <el-segmented v-model="mode" :options="modes" :disabled="!info" size="small" />
        </div>
        <div class="scope-viewport"><canvas ref="canvas" class="scope-canvas"></canvas></div>
        <div class="scope-foot"><span>{{ frame ? frame.frames.toLocaleString()+' 帧 / 窗口' : '未加载' }}</span><span>{{ busy?'正在读取':playing?'播放中':'暂停' }}</span><span v-if="capLimited">窗口受百万点上限约束</span></div>
      </section>
      <section class="playback-transport">
        <div class="playback-clock"><strong>{{ time(displayed) }}</strong><span>{{ time(maxFrame) }} · 标称采样时间</span></div>
        <el-slider :model-value="position" :max="Math.max(1,maxFrame)" :step="1" :disabled="!info"
          :format-tooltip="time" @input="v=>seek(Number(v))" />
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
          <small v-if="info&&!info.trajectory_links">旧记录或时间基准不连续：仅实测点余辉，不补连线。</small>
        </section>
        <section class="settings-group">
          <h2>回放定位</h2>
          <div class="field"><label>采样帧序号（从 0 开始）</label><el-input-number :model-value="position" :min="0" :max="maxFrame" :precision="0" :disabled="!info" @change="v=>seek(Number(v))" controls-position="right"/></div>
          <div class="field"><label>显示窗口 (s)</label><el-input-number v-model="windowSeconds" :min=".001" :max="60" :step=".05" :precision="3" controls-position="right"/></div>
          <div class="field" v-if="!pointMode"><label>显示 V/格（0 = 自动）</label><el-input-number v-model="timeVoltsDiv" :min="0" :max="100" :step=".1" :precision="3" controls-position="right"/></div>
          <el-checkbox v-model="grid">显示网格</el-checkbox>
        </section>
        <section v-if="pointMode" class="settings-group">
          <h2>轨迹显示</h2>
          <div class="field"><label>渲染方式</label><el-segmented v-model="crtMode" block :options="[{label:'点云',value:'points'},{label:'CRT 轨迹',value:'trajectory'}]"/></div>
          <div class="numeric-fields">
            <div class="field"><label>X 通道</label><el-select v-model="appearance.xChannel"><el-option v-for="ch in channels" :key="ch" :value="ch" :label="channelLabel(ch)" :disabled="ch===appearance.yChannel||(mode==='injector'&&ch===appearance.ttlChannel)"/></el-select></div>
            <div class="field"><label>Y 通道</label><el-select v-model="appearance.yChannel"><el-option v-for="ch in channels" :key="ch" :value="ch" :label="channelLabel(ch)" :disabled="ch===appearance.xChannel||(mode==='injector'&&ch===appearance.ttlChannel)"/></el-select></div>
          </div>
          <template v-if="mode==='injector'">
            <div class="field"><label>TTLB 通道</label><el-select v-model="appearance.ttlChannel"><el-option v-for="ch in channels" :key="ch" :value="ch" :label="channelLabel(ch)" :disabled="ch===appearance.xChannel||ch===appearance.yChannel"/></el-select></div>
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
