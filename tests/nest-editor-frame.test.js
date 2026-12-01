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
const { boot } = require('./harness.js');

const SRC = process.env.STAGE_DIR || '/home/user/site-deploy/final-stage';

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

test('every editor call site passes the sheet it is measuring', () => {
  const src = fs.readFileSync(path.join(SRC, 'app.js'), 'utf8');
  const bare = [...src.matchAll(/nestingSheetRect\(\s*\)/g)];
  assert.equal(bare.length, 0,
    'a bare nestingSheetRect() reads the size inputs and is wrong once a sheet is turned');
  // The definition itself takes the sheet parameter.
  assert.match(src, /function nestingSheetRect\(sheet\)/);
  // Pointer mapping, drag clamp, quarter turn, base search and base stamp all
  // name a sheet.
  for (const pattern of [
    /nestingSheetRect\(sheetAt\(Number\(svg\.dataset\.sheet\)\)\)/,
    /nestingSheetRect\(sheet\)/,
    /nestingSheetRect\(selectionSheet\(\)\)/,
  ]) assert.match(src, pattern, `missing ${pattern}`);
  const withArg = [...src.matchAll(/nestingSheetRect\([^)]/g)];
  assert.ok(withArg.length >= 6, `expected the call sites to pass a sheet, found ${withArg.length}`);
});
