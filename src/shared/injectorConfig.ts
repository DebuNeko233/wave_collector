export type TtlMode = 'unverified' | 'active_high' | 'active_low' | 'sync_pulse'
export type DebugCandidate = 'none' | 'high' | 'low' | 'raw'
export type CtrBackground = 'dark' | 'white'
export interface InjectorConfig {
  xChannel: number
  yChannel: number
  ttlChannel: number
  ttlMode: TtlMode
  ttlThresholdV: number
  ttlDelaySamples: number
  debugCandidate: DebugCandidate
  centerXV: number
  centerYV: number
  pixelsPerVX: number
  pixelsPerVY: number
  invertX: boolean
  invertY: boolean
  persistenceSeconds: number
  pointSizePx: number
  brightness: number
  background: CtrBackground
}
