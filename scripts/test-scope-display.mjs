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
