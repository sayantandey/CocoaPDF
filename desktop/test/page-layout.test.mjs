import assert from 'node:assert/strict';
import test from 'node:test';

import { layoutBounds } from '../renderer/page-layout.mjs';

test('page-layout selection stays in source page coordinates', () => {
  const page = { w: 600, h: 800 };
  assert.deepEqual(layoutBounds([150, 200, 450, 600], page, page), {
    left: .25, top: .25, width: .5, height: .5,
  });
  assert.deepEqual(layoutBounds([-20, 600, 150, 900], page, page), {
    left: 0, top: .75, width: .25, height: .25,
  });
});

test('page-layout selection requires valid overlapping evidence and matching page sizes', () => {
  const page = { w: 600, h: 800 };
  const bounds = [10, 100, 200, 500];
  assert.equal(layoutBounds(bounds, page, { w: 800, h: 600 }), null);
  assert.equal(layoutBounds(bounds, page, { w: 600, h: 780 }), null);
  assert.equal(layoutBounds(bounds, page, null), null);
  assert.equal(layoutBounds(bounds, { w: NaN, h: 800 }, page), null);
  assert.equal(layoutBounds([-50, 100, -20, 500], page, page), null);
  assert.equal(layoutBounds([100, Infinity, 200, 500], page, page), null);
});
