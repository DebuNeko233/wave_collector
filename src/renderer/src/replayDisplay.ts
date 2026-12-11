import type { InjectorConfig, PointWindowMode, TrajectoryLinkPolicy } from '../../shared/injectorConfig'
import { injectorDefaults } from './injectorCRT'
import { defaultScopeDisplay, TIME_DIV_SECONDS, VOLTS_DIV } from './scopeDisplay'

export type ReplayGate = 'unverified'|'active_high'|'active_low'|'raw'
export interface ReplayPointProfile {
  appearance: InjectorConfig
  renderMode: 'points'|'trajectory'
  retention: PointWindowMode
  pointLimit: number
  windowSeconds: number
  tau: number
  dwell: boolean
  glow: boolean
  linkPolicy: TrajectoryLinkPolicy
  antialias: boolean
  visibilityFloor: boolean
  grid: boolean
  gate: ReplayGate
}
export const replayProfile = (injector = false): ReplayPointProfile => ({
  appearance: { ...injectorDefaults, persistenceSeconds: .2 },
  renderMode: 'points', retention: 'count', pointLimit: injector ? 100000 : 20000,
  windowSeconds: .1, tau: .2, dwell: true, glow: true, linkPolicy: 'adaptive', antialias: true, visibilityFloor: true, grid: !injector, gate: 'unverified'
})
export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi,v))
const valid = (v: unknown, lo: number, hi: number): v is number =>
  typeof v==='number' && Number.isFinite(v) && v>=lo && v<=hi
const record = (v:unknown): Record<string,unknown> => v && typeof v==='object' ? v as Record<string,unknown> : {}
export function readAppearance(target: InjectorConfig, input: unknown) {
  const a=record(input)
  const ranges = {centerXV:[-100,100],centerYV:[-100,100],pixelsPerVX:[1,2000],pixelsPerVY:[1,2000],
    brightness:[.2,3],pointSizePx:[1,5],persistenceSeconds:[.02,15],ttlThresholdV:[-100,100],ttlDelaySamples:[-2048,2048],
    xChannel:[0,3],yChannel:[0,3],ttlChannel:[0,3]} as const
  for(const key of Object.keys(ranges) as (keyof typeof ranges)[]) {
    const [lo,hi]=ranges[key], v=a[key]
    if(valid(v,lo,hi) && (!['xChannel','yChannel','ttlChannel','ttlDelaySamples','pointSizePx'].includes(key)||Number.isInteger(v))) target[key]=v
  }
  for(const k of ['invertX','invertY'] as const) if(typeof a[k]==='boolean') target[k]=a[k]
  if(a.background==='white'||a.background==='dark')target.background=a.background
}
export function restorePoint(p:ReplayPointProfile, input:unknown) {
  const a=record(input)
  readAppearance(p.appearance,a.appearance)
  if(a.renderMode==='points'||a.renderMode==='trajectory')p.renderMode=a.renderMode
  if(a.retention==='count'||a.retention==='time'||a.retention==='phosphor')p.retention=a.retention
  if(valid(a.pointLimit,1000,1000000)&&Number.isInteger(a.pointLimit))p.pointLimit=a.pointLimit
  if(valid(a.windowSeconds,.001,60))p.windowSeconds=a.windowSeconds
  if(valid(a.tau,.02,15))p.tau=a.tau
  if(a.linkPolicy==='strict'||a.linkPolicy==='adaptive'||a.linkPolicy==='continuous')p.linkPolicy=a.linkPolicy
  for(const k of ['dwell','glow','grid','antialias','visibilityFloor'] as const)if(typeof a[k]==='boolean')p[k]=a[k]
  // Gate is intentionally not restored across different recording sessions.
  p.gate='unverified'
}
export function restoreTime(input:unknown) {
  const t=defaultScopeDisplay(), a=record(input)
  if(TIME_DIV_SECONDS.some(v=>v===a.secondsPerDiv)) t.secondsPerDiv=Number(a.secondsPerDiv)
  if(valid(a.horizontalShiftDiv,0,50)) t.horizontalShiftDiv=a.horizontalShiftDiv
  if(Array.isArray(a.voltsPerDiv)&&a.voltsPerDiv.length===4&&a.voltsPerDiv.every(x=>VOLTS_DIV.some(v=>v===x)))t.voltsPerDiv=[...a.voltsPerDiv]
  if(Array.isArray(a.centerVolts)&&a.centerVolts.length===4&&a.centerVolts.every(x=>valid(x,-100,100)))t.centerVolts=[...a.centerVolts]
  if(valid(a.adjustChannel,0,3)&&Number.isInteger(a.adjustChannel))t.adjustChannel=a.adjustChannel
  if(typeof a.showGrid==='boolean')t.showGrid=a.showGrid
  return t
}
export function fitPoint(a:InjectorConfig, b:readonly number[]) {
  if(b.length!==4||!b.every(Number.isFinite)||b[0]>b[1]||b[2]>b[3])return false
  a.centerXV=clamp((b[0]+b[1])/2,-100,100);a.centerYV=clamp((b[2]+b[3])/2,-100,100)
  a.pixelsPerVX=clamp(Math.round(700/Math.max(.001,b[1]-b[0])),1,2000)
  a.pixelsPerVY=clamp(Math.round(430/Math.max(.001,b[3]-b[2])),1,2000)
  return true
}
export function panPoint(a:InjectorConfig,dx:number,dy:number) {
  a.centerXV=clamp(a.centerXV-dx/((a.invertX?-1:1)*a.pixelsPerVX),-100,100)
  a.centerYV=clamp(a.centerYV+dy/((a.invertY?-1:1)*a.pixelsPerVY),-100,100)
}
