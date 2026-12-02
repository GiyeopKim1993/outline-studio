'use strict';
/*
 * The manual editor measures against the sheet it draws, not the size inputs.
 *
 * Auto-turn packs a job into the swapped frame and the summary reports it, but
 * the editor kept reading `nestingSheetRect()` from #sheetW/#sheetH. On a turned
 * 300x200 job the drawn SVG was 200x300 while every pointer coordinate was
 * scaled by 300 and every drag, quarter turn and base stamp was clamped to the
 * unturned frame - items could be dragged off the visible sheet and bases placed
 * outside it, while the exported PDF stayed correct. The packer's own
 * result.sheetWidthMm is now the authority.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { boot, fakeFile } = require('./harness.js');

const SRC = process.env.STAGE_DIR || require('node:path').join(__dirname, '..');

test('the editor frame follows the packed sheet, turned or not', () => {
  const { window } = boot();
  const rect = window.OutlineApp.nestingSheetRect;
  assert.equal(typeof rect, 'function', 'nestingSheetRect is exposed');

  // No pack yet: the typed inputs are all there is. (Compared field by field -
  // the app runs in the jsdom realm, so its object literal is not
  // reference-equal to one written here.)
  const frame = (r) => `${r.w}x${r.h}`;
  window.document.getElementById('sheetW').value = '300';
  window.document.getElementById('sheetH').value = '200';
  assert.equal(frame(rect(null)), '300x200');

  // A sheet packed in the turned frame is measured in that frame, even though
  // the inputs still say 300x200.
  assert.equal(frame(rect({ result: { sheetWidthMm: 200, sheetHeightMm: 300 } })), '200x300');

  // An unturned sheet keeps its own frame too.
  assert.equal(frame(rect({ result: { sheetWidthMm: 400, sheetHeightMm: 300 } })), '400x300');

  // A sheet with no usable numbers falls back rather than returning NaN.
  assert.equal(frame(rect({ result: {} })), '300x200');
});


// ---------------------------------------------------------------- behaviour
// Everything below drives the real app: a real batch, a real pack, a real
// drawing. The check that used to sit here read app.js as text and asserted on
// the shape of its call sites - no bare `nestingSheetRect()`, at least six
// calls with an argument, these three argument spellings present. That passed
// for exactly as long as nobody renamed a variable, and it failed the moment
// the view moved into shared/nest-view.js, which is a refactor that changes
// nothing about behaviour. What the editor owes the operator is not a source
// pattern; it is that a pointer lands where they clicked. So that is what is
// measured now.

const settle = (window, ms = 50) => new Promise((r) => window.setTimeout(r, ms));

async function until(window, fn, ms = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return true; await settle(window, 50); }
  return fn();
}

const SPECS = [
  { name: 'frame-a.png', width: 12, height: 12, period: 2, inset: 2 },
  { name: 'frame-b.png', width: 10, height: 14, period: 3, inset: 1 },
];

async function runBatch(window, bitmaps, specs) {
  const files = specs.map((spec, i) => { const tag = `frame${i}`; bitmaps.set(tag, spec); return fakeFile(spec.name, tag); });
  const input = window.document.getElementById('fileInput');
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  input.dispatchEvent(new window.Event('change'));
  await settle(window, 200);
  window.document.getElementById('batchProcessBtn').dispatchEvent(new window.Event('click'));
  const done = await until(window, () => window.__outline.batchStore.completedCount() >= specs.length);
  assert.ok(done, 'the batch finished');
  await settle(window, 100);
}

async function pack(window) {
  const doc = window.document;
  doc.getElementById('nestingStatus').textContent = '';
  doc.getElementById('nestingPreviewBtn').dispatchEvent(new window.Event('click'));
  const ok = await until(window, () => /행 \d+개|시트 \d+개|실패|없습니다/.test(doc.getElementById('nestingStatus').textContent));
  assert.ok(ok, 'the pack reported something: ' + doc.getElementById('nestingStatus').textContent);
}

const frame = (r) => `${r.w}x${r.h}`;
// jsdom lays nothing out, so a drawing has no box. Give it one: 800px wide for
// a 400 mm sheet means 1 px is half a millimetre, and any code that measured
// against the size inputs instead would scale by a different number.
const giveBox = (svg, w, h) => { svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: w, height: h, right: w, bottom: h, x: 0, y: 0 }); };

test('retyping the sheet size discards the pack, and its numbers with it', async () => {
  const { window, bitmaps } = boot();
  const doc = window.document;
  const A = window.OutlineApp;
  await runBatch(window, bitmaps, SPECS);
  await pack(window);

  assert.match(doc.getElementById('nestingStatus').textContent, /행 \d+개|시트 \d+개/,
    'the pack reported its rows');
  assert.match(doc.getElementById('nestSummaryText').textContent, /400 × 300/,
    'and the summary names the sheet');

  // Retyping the size throws the sheets away: they were packed for a different
  // sheet, and keeping them would let a stale preview be exported.
  doc.getElementById('sheetW').value = '120';
  doc.getElementById('sheetH').value = '90';
  doc.getElementById('sheetW').dispatchEvent(new window.Event('input'));
  await settle(window, 150);

  assert.equal(A.selectionSheet(), null, 'the discarded pack is gone');
  assert.ok(doc.getElementById('nestingPreview').classList.contains('hidden'),
    'and so is its drawing');
  // The numbers belonged to that drawing. Left on screen they read as a report
  // about the size just typed, which is not what they measured - the same shape
  // of defect as a comparison table that was hidden with its rows still in it.
  assert.equal(doc.getElementById('nestingStatus').textContent, '',
    'the status line must not keep reporting a discarded pack');
  assert.equal(doc.getElementById('nestSummaryText').textContent, '',
    'nor the summary name a sheet that is no longer packed');
});

test('a pointer on the drawing lands where it was clicked, in sheet millimetres', async () => {
  const { window, bitmaps } = boot();
  const doc = window.document;
  const A = window.OutlineApp;
  await runBatch(window, bitmaps, SPECS);
  await pack(window);

  const svg = doc.querySelector('#nestingPreview .nest-sheet.active svg');
  assert.ok(svg, 'a preview was drawn');
  giveBox(svg, 800, 600);
  const mm = A.svgPointToMm(svg, { clientX: 100, clientY: 75 });
  assert.ok(Math.abs(mm.x - 50) < 1e-9, `100px across an 800px drawing of a 400mm sheet is 50mm, got ${mm.x}`);
  assert.ok(Math.abs(mm.y - 37.5) < 1e-9, `75px of a 600px drawing of a 300mm sheet is 37.5mm, got ${mm.y}`);

  // And hit-testing agrees with the mapping: a point inside a placed piece
  // selects it, using the same frame.
  const placed = (A.activeSheet() || {}).result?.placements || [];
  assert.ok(placed.length, 'pieces were placed');
  const p = placed[0];
  const hit = A.hitTestNest({ x: p.xMm + p.widthMm / 2, y: p.yMm + p.heightMm / 2 }, A.activeSheet());
  assert.ok(hit && hit.kind === 'item', `the centre of a placed piece is a hit, got ${JSON.stringify(hit)}`);
  assert.equal(hit.index, 0);
  const miss = A.hitTestNest({ x: -50, y: -50 }, A.activeSheet());
  assert.equal(miss, null, 'a point off the sheet hits nothing');
});

test('a sheet the packer turned is measured in its turned frame', async () => {
  const { window, bitmaps } = boot();
  const doc = window.document;
  const A = window.OutlineApp;
  await runBatch(window, bitmaps, SPECS);
  // Twelve pieces on a 300x200 sheet: the packer measures the job both ways and
  // takes the turn (measured, and seen live: "200 × 300 mm · 대지 회전 적용").
  A.nestJobList().forEach((j) => A.setNestQty(j.key, 6));
  await settle(window, 80);
  doc.getElementById('sheetW').value = '300';
  doc.getElementById('sheetH').value = '200';
  doc.getElementById('sheetW').dispatchEvent(new window.Event('input'));
  doc.getElementById('sheetH').dispatchEvent(new window.Event('input'));
  doc.getElementById('sheetAutoTurn').checked = true;
  await pack(window);

  assert.match(doc.getElementById('nestSummaryText').textContent, /200 × 300 .*대지 회전 적용/,
    'the summary reports the turned frame');
  const sheet = A.selectionSheet();
  assert.ok(sheet, 'a turned sheet is on screen');
  assert.equal(frame(A.nestingSheetRect(sheet)), '200x300',
    'the editor measures the turned frame, not the 300x200 that was typed');
  assert.equal(doc.getElementById('sheetW').value, '300', 'the inputs still say what was typed');

  const svg = doc.querySelector('#nestingPreview .nest-sheet.active svg');
  assert.ok(svg, 'the turned sheet was drawn');
  giveBox(svg, 600, 900);   // 200 mm across 600 px: 1 px = 1/3 mm
  const mm = A.svgPointToMm(svg, { clientX: 300, clientY: 450 });
  assert.ok(Math.abs(mm.x - 100) < 1e-9,
    `300px of a 600px drawing of a 200mm-wide turned sheet is 100mm, got ${mm.x}`);
  assert.ok(Math.abs(mm.y - 150) < 1e-9,
    `450px of a 900px drawing of a 300mm-tall turned sheet is 150mm, got ${mm.y}`);
});
