'use strict';
/*
 * Auto-turning the sheet.
 *
 * Measured on real standees: six 149 mm pieces on a 300x200 sheet pack to two
 * sheets as typed, but one sheet when the same sheet is fed turned 90 degrees
 * (two rows of standees fit the long way). The size input stays the operator's,
 * so the auto path tries both orientations of the very same sheet and keeps
 * the better one - fewer unplaced, fewer sheets, then coverage ahead by a
 * point; a tie keeps the typed orientation, and the switch can turn it off.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { boot } = require('./harness.js');

const rect = (w, h) => {
  const ppm = 2;
  return [[0, 0], [w * ppm, 0], [w * ppm, h * ppm], [0, h * ppm]];
};
function piece(name, wMm, hMm) {
  return {
    name, width: wMm * 2, height: hMm * 2, pixelsPerMm: 2,
    widthMm: wMm, heightMm: hMm, cutPaths: [rect(wMm, hMm)], whitePaths: [rect(wMm, hMm)],
  };
}
const OPTS = { sheetWidthMm: 300, sheetHeightMm: 200, marginMm: 1, clearanceMm: 0.25, fillBases: false, order: 'auto' };

test('a portrait sheet is packed turned when the turn saves a sheet', () => {
  const { window } = boot();
  const items = Array.from({ length: 12 }, (_, i) => piece(`p${i}`, 60, 140));

  const job = window.OutlineApp.packJobForSize(items, { ...OPTS });
  assert.equal(job.turned, true, 'the turn wins');
  assert.equal(job.w, 200);
  assert.equal(job.h, 300);
  assert.equal(job.packed.sheets.length, 2);

  // Without the turn the same job needs a whole sheet more.
  const plain = window.OutlineNesting.packSheets(items, { ...OPTS, order: 'size-desc' });
  assert.equal(plain.sheets.length, 3);
});

test('the typed orientation stays when it is already the good one', () => {
  const { window } = boot();
  const items = Array.from({ length: 12 }, (_, i) => piece(`p${i}`, 60, 140));
  // 400x300 fits all twelve unturned (two rows of six); turned it would need
  // two sheets, so the typed orientation must win.
  const job = window.OutlineApp.packJobForSize(items, { ...OPTS, sheetWidthMm: 400, sheetHeightMm: 300 });
  assert.equal(job.turned, false);
  assert.equal(job.packed.sheets.length, 1);
  assert.equal(job.w, 400);
});

test('a perfect tie keeps the typed orientation', () => {
  const { window } = boot();
  const items = Array.from({ length: 12 }, (_, i) => piece(`p${i}`, 60, 60));
  const job = window.OutlineApp.packJobForSize(items, { ...OPTS, sheetWidthMm: 300, sheetHeightMm: 300 });
  assert.equal(job.turned, false, 'square sheet, square pieces: nothing to gain');
  assert.equal(job.packed.sheets.length, 1);
});

test('the switch disables the turn', () => {
  const { window } = boot();
  const doc = window.document;
  const items = Array.from({ length: 12 }, (_, i) => piece(`p${i}`, 60, 140));

  assert.equal(doc.getElementById('sheetAutoTurn').checked, true, 'on by default');
  assert.equal(window.OutlineApp.nestingOptions().autoTurn, true);

  const off = window.OutlineApp.packJobForSize(items, { ...OPTS, autoTurn: false });
  assert.equal(off.turned, false);
  assert.equal(off.packed.sheets.length, 3, 'as typed, without the turn');

  doc.getElementById('sheetAutoTurn').checked = false;
  doc.getElementById('sheetAutoTurn').dispatchEvent(new window.Event('change'));
  assert.equal(window.OutlineApp.nestingOptions().autoTurn, false);
});
