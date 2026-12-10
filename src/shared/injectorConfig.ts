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

export type PointWindowMode = 'count' | 'time' | 'phosphor'
export type TrajectoryLinkPolicy = 'strict' | 'adaptive' | 'continuous'
export interface PointWindowConfig {
  windowMode: PointWindowMode
  pointLimit: number
  windowSeconds: number
  renderMode?: 'points' | 'trajectory'
  trajectoryTauSeconds?: number
  trajectoryDwell?: boolean
  trajectoryGlow?: boolean
  trajectoryLinkPolicy?: TrajectoryLinkPolicy
  trajectoryAntialias?: boolean
  trajectoryVisibilityFloor?: boolean
}
export type CrtRunConfig = InjectorConfig & Partial<PointWindowConfig> & {
  rasterWidth?: number
  rasterHeight?: number
  clearToken?: number
  requestId?: number
  active?: boolean
}
