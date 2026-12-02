'use strict';
/*
 * Per-design quantities in the nest list.
 *
 * Before this, a nesting job was exactly "one piece per design": the operator
 * converted six standees and got six pieces on the sheets, with no way to say
 * that the popular one goes twelve times. The list now shows every design that
 * can reach a sheet — converted batch results and imported PDFs alike — with a
 * count field, and the packer receives that many independent items.
 *
 * Two layers are pinned here:
 *   1. the engine's pure expansion (`expandByQuantity`) and what the packer does
 *      with repeated designs,
 *   2. the real app in jsdom: rows appear, a typed count changes the job, and a
 *      count of 0 takes the design out.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { boot, fakeFile } = require('./harness.js');

const SRC = process.env.STAGE_DIR || require('node:path').join(__dirname, '..');

// ---------------------------------------------------------------- engine layer
const mod = { exports: {} };
const win = {};
win.self = win;
win.navigator = { userAgent: 'node', platform: 'node', appName: 'node' };
const load = (code, args) => new Function('window', 'globalThis', 'self', 'navigator', 'console', 'module', 'exports', code)(...args);
const clipper = (() => {
  load(fs.readFileSync(path.join(SRC, 'vendor/clipper.js'), 'utf8'),
    [win, win, win, win.navigator, console, mod, mod.exports]);
  return mod.exports;
})();
load(fs.readFileSync(path.join(SRC, 'nesting-geometry.js'), 'utf8'), [win, win, win, win.navigator, console]);
load(fs.readFileSync(path.join(SRC, 'nesting.js'), 'utf8'), [win, win, win, win.navigator, console]);
const N = win.OutlineNesting;
N.exposeClipper(clipper);

function item(name, wMm, hMm, qtyKey) {
  const ppm = 2;
  const rect = [[0, 0], [wMm * ppm, 0], [wMm * ppm, hMm * ppm], [0, hMm * ppm]];
  return {
    name, qtyKey, width: wMm * ppm, height: hMm * ppm, pixelsPerMm: ppm,
    widthMm: wMm, heightMm: hMm, cutPaths: [rect], whitePaths: [rect],
  };
}

test('a design with no count still goes once', () => {
  const designs = [item('a', 60, 80, 'batch:0'), item('b', 60, 80, 'batch:1')];
  assert.equal(N.expandByQuantity(designs, new Map()).length, 2);
  assert.equal(N.expandByQuantity(designs, null).length, 2);
  assert.deepEqual(N.expandByQuantity(designs, {}).map((i) => i.name), ['a', 'b']);
});

test('a count of 3 becomes three independent items', () => {
  const designs = [item('a', 60, 80, 'batch:0')];
  const job = N.expandByQuantity(designs, new Map([['batch:0', 3]]));
  assert.equal(job.length, 3);
  // Distinct objects: the search splices by identity, so shared references
  // would let one placement remove every copy.
  assert.notEqual(job[0], job[1]);
  for (const copy of job) {
    assert.equal(copy.widthMm, 60);
    assert.equal(copy.heightMm, 80);
    assert.equal(copy.qtyKey, 'batch:0');
  }
});

test('a count of 0 leaves the design out of the job', () => {
  const designs = [item('a', 60, 80, 'batch:0'), item('b', 60, 80, 'batch:1')];
  const job = N.expandByQuantity(designs, { 'batch:0': 0 });
  assert.deepEqual(job.map((i) => i.name), ['b']);
});

test('counts are integers clamped to the engine limit', () => {
  const designs = [item('a', 60, 80, 'k')];
  assert.equal(N.copiesOf('2.9'), 2);
  assert.equal(N.copiesOf(-4), 0);
  assert.equal(N.copiesOf('abc'), 0);
  assert.equal(N.copiesOf(N.MAX_COPIES + 500), N.MAX_COPIES);
  assert.equal(N.expandByQuantity(designs, { k: 2.9 }).length, 2);
  assert.equal(N.expandByQuantity(designs, { k: 5000 }).length, N.MAX_COPIES);
});

test('repeated designs pack as separate pieces', () => {
  const designs = [item('a', 60, 80, 'batch:0'), item('b', 60, 80, 'batch:1')];
  const job = N.expandByQuantity(designs, new Map([['batch:0', 3], ['batch:1', 2]]));
  const packed = N.packSheets(job, {
    sheetWidthMm: 400, sheetHeightMm: 300, marginMm: 1, clearanceMm: 0.25,
    fillBases: false, order: 'size-desc',
  });
  const names = packed.sheets.flatMap((s) => s.result.placements.map((p) => s.subset[p._idx].name));
  assert.deepEqual(packed.unplaced, []);
  assert.deepEqual(names.slice().sort(), ['a', 'a', 'a', 'b', 'b']);
});

// ------------------------------------------------------------------- app layer
const settle = (window, ms = 50) => new Promise((r) => window.setTimeout(r, ms));

async function until(window, fn, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await settle(window, 50);
  }
  return fn();
}

async function runBatch(window, bitmaps, specs) {
  const files = specs.map((spec, i) => {
    const tag = `qty${i}`;
    bitmaps.set(tag, spec);
    return fakeFile(spec.name, tag);
  });
  const input = window.document.getElementById('fileInput');
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  input.dispatchEvent(new window.Event('change'));
  await settle(window, 200);
  window.document.getElementById('batchProcessBtn').dispatchEvent(new window.Event('click'));
  const done = await until(window, () => window.__outline.batchStore.completedCount() >= specs.length);
  assert.ok(done, 'the batch finished');
  await settle(window, 100);
  return window;
}

const SPECS = [
  { name: 'standee-a.png', width: 12, height: 12, period: 2, inset: 2 },
  { name: 'standee-b.png', width: 10, height: 14, period: 3, inset: 1 },
];

test('the nest list shows every converted design with a count field', async () => {
  const { window, bitmaps } = boot();
  await runBatch(window, bitmaps, SPECS);

  const job = window.OutlineApp.nestJobList();
  assert.equal(job.length, 2, `rows: ${JSON.stringify(job)}`);
  assert.equal(job.map((j) => j.qty).join(','), '1,1');
  assert.equal(job.map((j) => j.source).join(','), '변환,변환');

  const rows = window.document.querySelectorAll('#nestItemList .nest-item-row');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].querySelector('.qty-input').value, '1');
  assert.equal(rows[0].querySelectorAll('.qty-step').length, 2);
  assert.match(window.document.getElementById('nestJobCount').textContent, /디자인 2종 · 2개/);
});

test('a typed count is what reaches the packer', async () => {
  const { window, bitmaps } = boot();
  await runBatch(window, bitmaps, SPECS);
  const doc = window.document;
  const [a, b] = window.OutlineApp.nestJobList();

  // The stepper is the same code path as typing: both land in setNestQty.
  const rowA = doc.querySelector(`#nestItemList [data-key="${a.key}"]`);
  rowA.querySelector('.qty-input').value = '3';
  rowA.querySelector('.qty-input').dispatchEvent(new window.Event('change'));
  assert.equal(window.OutlineApp.nestJobList()[0].qty, 3);
  assert.match(doc.getElementById('nestJobCount').textContent, /4개/);

  const items = await window.OutlineApp.collectNestingItems();
  assert.equal(items.length, 4);
  const perName = {};
  for (const it of items) perName[it.name] = (perName[it.name] || 0) + 1;
  assert.deepEqual(Object.values(perName).sort(), [1, 3]);
  // Copies are separate objects, so the packer can place them independently.
  assert.equal(new Set(items).size, 4);

  // A count of 0 drops the design without deleting anything.
  window.OutlineApp.setNestQty(b.key, 0);
  const without = await window.OutlineApp.collectNestingItems();
  assert.equal(without.length, 3);
  assert.ok(without.every((it) => it.name !== b.name));
  assert.match(doc.getElementById('nestingStatus').textContent, /자동 배치를 다시/);
  assert.ok(doc.querySelector(`#nestItemList [data-key="${b.key}"]`).classList.contains('qty-off'));
});

test('an imported PDF joins the same list with its own count', async () => {
  const { window, bitmaps } = boot();
  await runBatch(window, bitmaps, SPECS);
  const doc = window.document;

  // Stand in for what importFinishedPdfs stores: a finished PDF arrives with its
  // plates already built, so the row only has to carry name, size and count.
  window.__outline.pdfNestingItems.push({
    qtyKey: 'pdf:1', name: 'standee-c', fileName: 'standee-c.pdf',
    widthMm: 90, heightMm: 120, thumb: null, pixels: 'plate', cutPaths: [[[0, 0]]], whitePaths: [[[0, 0]]],
  });
  window.OutlineApp.renderNestItemList();

  const job = window.OutlineApp.nestJobList();
  assert.equal(job.map((j) => j.source).join(','), 'PDF,변환,변환');
  assert.equal(job[0].qty, 1);
  const row = doc.querySelector('#nestItemList [data-key="pdf:1"]');
  assert.ok(row, 'the PDF design has a row');
  assert.match(row.querySelector('.item-meta').textContent, /90\.0 × 120\.0 mm/);
  assert.ok(row.querySelector('.item-remove'), 'an imported PDF can be taken back out');

  // Counts are per row: five of the PDF, one of each converted design.
  window.OutlineApp.setNestQty('pdf:1', 5);
  assert.match(doc.getElementById('nestJobCount').textContent, /디자인 3종 · 7개/);
  const items = await window.OutlineApp.collectNestingItems();
  const perName = {};
  for (const it of items) perName[it.name] = (perName[it.name] || 0) + 1;
  assert.equal(perName['standee-c'], 5);
  assert.equal(items.length, 7);

  // Removing the row removes the design and its count, not the converted ones.
  row.querySelector('.item-remove').dispatchEvent(new window.Event('click'));
  assert.equal(window.__outline.pdfNestingItems.length, 0);
  assert.equal(window.OutlineApp.nestJobList().length, 2);
  assert.match(doc.getElementById('nestJobCount').textContent, /디자인 2종 · 2개/);
});
