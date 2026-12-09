import assert from 'node:assert/strict'
import { injectorDefaults, ttlVisibility, toPixel, InjectorCRT } from '../src/renderer/src/injectorCRT.ts'
const cfg = { ...injectorDefaults }
assert.equal(ttlVisibility(10, cfg), 'unverified', 'Unknown TTL must never draw as verified')
cfg.debugCandidate = 'high'
cfg.ttlThresholdV = 2.2
assert.equal(ttlVisibility(3.3, cfg), 'visible')
assert.equal(ttlVisibility(0.1, cfg), 'hidden')
cfg.debugCandidate = 'low'
assert.equal(ttlVisibility(3.3, cfg), 'hidden')
assert.equal(ttlVisibility(0.1, cfg), 'visible')
cfg.ttlMode = 'active_high'
assert.equal(ttlVisibility(3.3, cfg), 'visible')
assert.equal(ttlVisibility(null, cfg), 'unverified', 'No missing TTL substitution')
cfg.ttlMode = 'sync_pulse'
assert.equal(ttlVisibility(3.3, cfg), 'unverified', 'Pulse TTL is not a level gate')
cfg.ttlMode = 'active_low'
const model = new InjectorCRT()
cfg.ttlThresholdV = 1
model.ingest([[0, 0, 0], [1, .2, 3], [2, .4, 0], [3, .6, 3]], undefined, [0,1,2], cfg)
assert.equal(model.stats.visiblePreview, 2)
assert.equal(model.stats.blankedPreview, 2)
model.reset()
assert.equal(model.stats.visiblePreview, 0)
const px = toPixel(1, 1, { ...cfg, centerXV: 0, centerYV: 0, pixelsPerVX: 100, pixelsPerVY: 100 }, 600, 400)
assert.deepEqual(px, {px: 400, py: 100})
console.log('PASS: TTL polarity is explicit, no raw retrace lines, fixed XY mapping, bounded raster')


// Snapshot replacement test independent of the browser's canvas implementation.
globalThis.document = { createElement: () => ({
  width: 0, height: 0,
  getContext: () => ({ createImageData: (width,height)=>({data:new Uint8ClampedArray(width*height*4)}),
    putImageData:()=>{} })
}) }
const raster = new InjectorCRT()
const frame = (index, count, processed) => {
  const bytes = Buffer.alloc(8)
  bytes.writeUInt32LE(index,0)
  bytes.writeUInt32LE(count,4)
  return { width:160, height:160, encoding:'sparse_u32_u32',
    data:bytes.toString('base64'), processed, window_mode:'count' }
}
assert.ok(raster.ingestDensity(frame(100,100000,100000),cfg))
assert.equal(raster.grid[100],100000)
assert.ok(raster.ingestDensity(frame(101,2000,102000),cfg))
assert.equal(raster.grid[100],0)
assert.equal(raster.grid[101],2000)
assert.ok(raster.ingestDensity({width:160,height:160,encoding:'sparse_u32_u32',data:'',processed:103000,window_mode:'count'},cfg))
assert.equal(raster.grid[101],0)
console.log('PASS: exact snapshot replacement, no lingering expired pixels')
