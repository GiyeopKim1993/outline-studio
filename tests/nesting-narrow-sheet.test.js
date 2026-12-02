'use strict';
/*
 * Narrow sheets must not abandon placeable pieces.
 *
 * The multi-sheet loop stops feeding a leftover into the next sheet when the
 * packer calls it 'sheet-size'. That label used to mean "some variant is
 * wider than the sheet", which is true of almost every standee on a 150 mm
 * wide sheet: the 90-degree variant overruns it while the upright one fits
 * fine. The loop therefore gave up with pieces still placeable - 12 standees
 * on 150x500 packed 7 and reported 5 unplaced. The label now means "no
 * variant fits the frame at all", and the rest go on to the next sheet.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = process.env.STAGE_DIR || require('node:path').join(__dirname, '..');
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

function piece(name, wMm, hMm) {
  const ppm = 2;
  const rect = [[0, 0], [wMm * ppm, 0], [wMm * ppm, hMm * ppm], [0, hMm * ppm]];
  return {
    name, width: wMm * ppm, height: hMm * ppm, pixelsPerMm: ppm,
    widthMm: wMm, heightMm: hMm, cutPaths: [rect], whitePaths: [rect],
  };
}

test('leftovers that fit upright continue to the next sheet', () => {
  // 149 mm tall pieces on a 150x500 sheet: three rows fit per sheet, and the
  // turned variant (149 wide) overruns the 148 mm usable width - exactly the
  // combination that used to be mislabelled sheet-size and dropped.
  const items = Array.from({ length: 4 }, (_, i) => piece(`s${i}`, 90, 149));
  const packed = N.packSheets(items, {
    sheetWidthMm: 150, sheetHeightMm: 500, marginMm: 1, clearanceMm: 0.25,
    fillBases: false, order: 'auto',
  });
  assert.deepEqual(packed.unplaced, [], 'nothing is abandoned');
  assert.equal(packed.sheets.length, 2, 'three rows per sheet, four pieces');
  const placed = packed.sheets.reduce((a, s) => a + s.result.placements.length, 0);
  assert.equal(placed, 4);
});

test('a piece that fits no variant is still reported sheet-size', () => {
  const items = [piece('huge', 400, 400), piece('s0', 90, 149)];
  const packed = N.packSheets(items, {
    sheetWidthMm: 150, sheetHeightMm: 500, marginMm: 1, clearanceMm: 0.25,
    fillBases: false, order: 'auto',
  });
  assert.equal(packed.unplaced.length, 1);
  assert.equal(packed.unplaced[0].name, 'huge');
  assert.equal(packed.unplaced[0].reason, 'sheet-size');
  const placed = packed.sheets.reduce((a, s) => a + s.result.placements.length, 0);
  assert.equal(placed, 1, 'the placeable piece still packs');
});
