import assert from 'node:assert/strict'
import { ScopeHistory, scopeWindow, autoVoltsPerDiv, scopeY,
  TIME_DIV_SECONDS, VOLTS_DIV, defaultScopeDisplay } from '../src/renderer/src/scopeDisplay.ts'

const h = new ScopeHistory(3)
assert.equal(h.ingest({start_index: 0,frames: 100,rate: 1000,
  data: [[[-2, 2],[-1, 1]], [[0,1],[0,1]]] }, [0,1]), true)
assert.equal(h.ingest({start_index: 100,frames: 100,rate: 1000,
  data: [[[-2, 2],[-1, 1]], [[0,1],[0,1]]] }, [0,1]), true)
assert.equal(h.hasGaps, false)
assert.equal(h.ingest({start_index: 350,frames: 100,rate: 1000,
  data: [[[-2, 2],[-1, 1]], [[0,1],[0,1]]] }, [0,1]), true)
assert.equal(h.hasGaps, true, 'Uncaptured NORMAL interval must remain a gap')
assert.equal(h.slices.length, 3)
let view = scopeWindow(h.latest, .01, 0)
assert.deepEqual([view.left, view.right], [350,450])
view = scopeWindow(h.latest, .01, 4)
assert.deepEqual([view.left, view.right], [310,410])
assert.equal(scopeWindow(h.latest, 0, 0).secondsPerDiv, .01)
assert.equal(h.ingest({start_index: 450,frames: 100,rate: 1000,
  data: [[[-2,2]],[[-1,1]]] }, [0,1]), true)
assert.equal(h.slices.length, 3, 'History must be bounded')
assert.equal(h.ingest({start_index: 10,frames: 100,rate: 1000,
  data: [[[-2,2]],[[-1,1]]] }, [0,1]), true)
assert.equal(h.slices.length, 1, 'New session must reset stale samples')
assert.equal(h.ingest({start_index: 110,frames: 100,rate: 1000,
  data: [[[5,-5]],[[0,1]]] }, [0,1]), false, 'Inverted envelope must be rejected')
assert.equal(h.slices.length, 1)
assert.equal(h.ingest({start_index: 110,frames: 100,rate: 2000,
  data: [[[0,1]],[[0,1]]] }, [0,1]), true)
assert.equal(h.slices.length, 1, 'Changing sample rate resets old timebase')
assert.equal(scopeY(1, 0, .5, 200, 20), 160)
assert.equal(autoVoltsPerDiv(3.5), 1)
assert.equal(defaultScopeDisplay().voltsPerDiv.length, 4)
assert.ok(TIME_DIV_SECONDS.length >= 15 && VOLTS_DIV.length >= 10)
console.log('PASS: bounded real-time envelope history, visible gaps, timebase and voltage transforms')

const g = new ScopeHistory(5)
g.ingest({ start_index: 0, frames: 400, rate: 4000,
  data: [[[-2,-1],[-1,0],[0,1],[1,3]]] }, [0])
const range = scopeWindow(g.latest, .01, 0)
const project = (await import('../src/renderer/src/scopeDisplay.ts')).projectEnvelope
const raster = project(g.slices, 0, range, 100)
assert.equal(raster.covered, 4)
assert.equal(raster.peak, 3)
assert.equal(raster.seen.reduce((a,b)=>a+b,0), 4)
assert.equal(raster.lo[12], -2)
assert.equal(raster.hi[87], 3)


// Square-wave regression: high and low plateaus must produce visible horizontal
// strokes, while the transition bucket stays a vertical min/max envelope.
const { projectPlateaus } = await import('../src/renderer/src/scopeDisplay.ts')
const square = new ScopeHistory(4)
square.ingest({
  start_index: 0, frames: 1000, rate: 10000,
  data: [[
    [2,2.015], [2,2.015], [2,2.015],
    [0,2.015], // measured switching edge: do not pretend it is a plateau
    [0,0.015], [0,0.015], [0,0.015],
    [2,2.015], [2,2.015], [0,2.015]
  ]]
}, [0])
const field = { left: 0, right: 1000, rate: 10000, secondsPerDiv: .01 }
const strokes = projectPlateaus(square.slices, 0, field, 1000, .025)
assert.equal(strokes.length, 3)
assert.deepEqual(strokes.map(s => [s.x0, s.x1]), [
  [0,300], [400,700], [700,900]
])
assert.ok(strokes[0].volts > 2 && strokes[1].volts < .02)
const { projectPlateauEdges } = await import('../src/renderer/src/scopeDisplay.ts')
const edges = projectPlateauEdges(strokes, .025)
assert.deepEqual(edges, [{ x: 700, from: strokes[1].volts, to: strokes[2].volts }],
  'Adjacent measured flat bins must have the square-wave vertical transition')
assert.ok(!strokes.some(s => s.x0 < 400 && s.x1 > 300),
  'Do not join high level to low level across a switching transition')

// Missing acquisition windows are not connected into fake horizontal lines.
square.ingest({
  start_index: 1200, frames: 100, rate: 10000,
  data: [[[2,2],[2,2]]]
}, [0])
const acrossGap = projectPlateaus(square.slices, 0,
  { left: 0, right: 1500, rate: 10000, secondsPerDiv: .015 }, 1500, .025)
assert.ok(!acrossGap.some(s => s.x0 < 1200 && s.x1 > 1000),
  'A missing NORMAL acquisition window must remain blank')
assert.ok(acrossGap.some(s => s.x0 === 1200 && s.x1 === 1300),
  'Following valid window should display its own flat level')
assert.ok(projectPlateauEdges(acrossGap, .025).every(edge => edge.x !== 1200),
  'Do not connect a different trigger window, even with a constant level')
console.log('PASS: measured square-wave horizontal plateaus, vertical edges and unbridged gaps')


// Layout regression: frame index must not overlap CH1 V/div inside the canvas.
const { readFileSync } = await import('node:fs')
const { resolve } = await import('node:path')
const vue = readFileSync(resolve(import.meta.dirname, '../src/renderer/src/App.vue'), 'utf8')
assert.match(vue, /class="scope-frame-index"/)
assert.doesNotMatch(vue, /ctx\.fillText\([^\n]*previewStart\.value/,
  'Frame index cannot be painted over a channel V\/div')
const css = readFileSync(resolve(import.meta.dirname, '../src/renderer/src/style.css'), 'utf8')
assert.match(css, /\.scope-foot>\.scope-frame-index\{/)

const { stepScopeTimeDivision } = await import('../src/renderer/src/scopeDisplay.ts')
assert.equal(stepScopeTimeDivision(.001, undefined, -1), .0005)
assert.equal(stepScopeTimeDivision(.001, undefined, 1), .002)
assert.equal(stepScopeTimeDivision(0, { frames: 1000, rate: 100000 }, -1), .000005)
assert.equal(stepScopeTimeDivision(2, undefined, 1), 2)
assert.equal(stepScopeTimeDivision(.000001, undefined, -1), .000001)
