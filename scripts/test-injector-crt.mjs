import assert from 'node:assert/strict'
import { selectMappedChannel } from '../src/shared/channelMapping.ts'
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

const mapping={xChannel:0,yChannel:1,ttlChannel:2}
assert.deepEqual(selectMappedChannel(mapping,'xChannel',1,[0,1],false),{xChannel:1,yChannel:0,ttlChannel:2})
assert.deepEqual(selectMappedChannel(mapping,'ttlChannel',0,[0,1,2],true),{xChannel:2,yChannel:1,ttlChannel:0})
assert.deepEqual(selectMappedChannel(mapping,'yChannel',3,[0,1,2,3],true),{xChannel:0,yChannel:3,ttlChannel:2})
assert.deepEqual(selectMappedChannel(mapping,'xChannel',2,[0,1,2],false),{xChannel:2,yChannel:1,ttlChannel:2})
assert.equal(selectMappedChannel(mapping,'xChannel',3,[0,1,2],true),null)
assert.equal(selectMappedChannel(mapping,'ttlChannel',0,[0,1],false),null)
assert.equal(selectMappedChannel(mapping,'xChannel','1',[0,1],false),null)
assert.deepEqual(mapping,{xChannel:0,yChannel:1,ttlChannel:2})
// Every legal assignment remains reachable even when all recorded channels are used.
for(const a of [0,1,2])for(const b of [0,1,2])if(a!==b){
  const c=[0,1,2].find(n=>n!==a&&n!==b)
  let next=selectMappedChannel(mapping,'xChannel',a,[0,1,2],true)
  next=selectMappedChannel(next,'yChannel',b,[0,1,2],true)
  assert.deepEqual(next,{xChannel:a,yChannel:b,ttlChannel:c})
}
console.log('PASS: replay channel role swaps, two/three/four-channel files, invalid selection rejection')
