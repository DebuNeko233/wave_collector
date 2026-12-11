import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const vue = readFileSync(resolve(root, 'src/renderer/src/App.vue'), 'utf8')
const css = readFileSync(resolve(root, 'src/renderer/src/style.css'), 'utf8')

// Icon components render an SVG sized in em, not a component supporting :size.
// All free-standing SVG components must be inside a sized ElIcon wrapper.
const wrappers = [...vue.matchAll(/<el-icon\b([^>]*)>([\s\S]*?)<\/el-icon>/g)]
assert.equal(wrappers.length, 6, 'Expected brand, 4 nav icons and event icon')
const required = new Map([
  ['DataLine', { px: 24, klass: 'brand-icon' }],
  ['Monitor', { px: 20, klass: 'rail-icon' }],
  ['VideoPlay', { px: 20, klass: 'rail-icon' }],
  ['Scissor', { px: 20, klass: 'rail-icon' }],
  ['Setting', { px: 20, klass: 'rail-icon' }]
])
for (const [tag, config] of required) {
  const found = wrappers.filter(([, attrs, inner]) =>
    attrs.includes(`class="${config.klass}"`) &&
    attrs.includes(`:size="${config.px}"`) &&
    inner.includes(`<${tag} />`))
  assert.equal(found.length, 1, `Unwrapped or incorrectly sized icon: ${tag}`)
  assert.doesNotMatch(vue, new RegExp(`<${tag}[^>]*:size=`), `Do not set :size on ${tag} SVG component`)
}
const arrow = wrappers.filter(([, attrs, inner]) =>
  attrs.includes('class="events-chevron"') &&
  attrs.includes(':size="14"') &&
  inner.includes('ArrowUp : ArrowDown'))
assert.equal(arrow.length, 1, 'Event chevron must be inside 14px ElIcon')
for (const selector of [
  '.application .el-icon>svg',
  '.brand-symbol .brand-icon',
  '.rail-link .rail-icon',
  '.events-toggle .events-chevron svg',
  '.application .el-button>.el-icon',
  '.application .el-select__caret'
]) {
  assert.ok(css.includes(selector + '{'), `Missing bounded icon styling: ${selector}`)
}
for (const icon of ['FolderOpened', 'VideoPlay', 'VideoPause', 'Download']) {
  assert.ok(vue.includes(`:icon="${icon}"`), `ElButton icon should use the button icon API: ${icon}`)
}
assert.doesNotMatch(css, /(?:^|\n)\s*(?:svg|\.application svg)\s*\{/, 'Avoid broad global SVG size rules')
console.log('PASS: all app SVG icons have explicit wrappers or bounded Element Plus button sizing')


const compactControls = [
  ':aria-pressed="scopeDisplay.adjustChannel === ch.id"',
  'class="scope-toolbar-tools"',
  ':icon="Aim"',
  '@wheel="onPointWheel"',
  'window.addEventListener(\'keydown\', onScopeKeydown)'
]
for (const text of compactControls) {
  assert.ok(vue.includes(text), 'Missing scope interaction: ' + text)
}
for (const selector of [
  '.scope-toolbar-tools>.el-button{',
  '.trace-key.focused{',
  '.implant-channel-map{',
  '@media(max-width:1320px){'
]) {
  assert.ok(css.includes(selector), 'Scope toolbar missing responsive styling: ' + selector)
}

assert.doesNotMatch(vue, /有效预览|crtCounts\.hidden|crtCounts\.visible/,
  'Do not show cumulative TTL statistics in the point-cloud footer')
assert.ok(vue.includes('activeWindow.pointLimit'))
assert.ok(vue.includes('activeWindow.windowSeconds'))

const replay = readFileSync(resolve(root,'src/renderer/src/views/ReplayView.vue'),'utf8')
for(const control of ['@wheel="wheel"','@pointerdown="dragStart"','timeSettings.voltsPerDiv[timeSettings.adjustChannel]','v-model="retention"','读取录制标定','wave-collector-replay-display-v1','const xyProfile=reactive(replayProfile())'])
  assert.ok(replay.includes(control),'Missing replay display control: '+control)

for(const role of ['xChannel','yChannel','ttlChannel']){
  assert.ok(replay.includes("selectChannel('"+role+"',v)"),'Missing selectable replay channel: '+role)
}
assert.ok(replay.includes('@click="swapXY"'))
assert.doesNotMatch(replay,/:disabled="ch===appearance\.(?:xChannel|yChannel|ttlChannel)/)
