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
