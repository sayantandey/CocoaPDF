import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DocumentTabs, fitPageWidth, pageAnchor, pageNaturalWidth, scrollForAnchor, zoomStep,
} from '../renderer/document-review.mjs';

test('opening an existing tab keeps its original position and selects it', () => {
  const tabs = new DocumentTabs();
  tabs.open('first');
  tabs.open('second');
  tabs.open('third');
  tabs.open('first');

  assert.deepEqual(tabs.ids, ['first', 'second', 'third']);
  assert.equal(tabs.activeId, 'first');
  assert.equal(tabs.relative('first', -1), 'third');
  assert.equal(tabs.relative('third', 1), 'first');
});

test('closing a tab keeps the active tab or chooses a neighboring replacement', () => {
  const tabs = new DocumentTabs();
  for (const id of ['first', 'second', 'third', 'fourth']) tabs.open(id);
  tabs.open('second');
  tabs.close('first');
  assert.equal(tabs.activeId, 'second');
  tabs.close('second');
  assert.equal(tabs.activeId, 'third');
  tabs.close('fourth');
  assert.equal(tabs.activeId, 'third');
  tabs.close('third');
  assert.equal(tabs.activeId, null);
  assert.equal(tabs.relative('third', 1), null);
});

test('continues from the actual fit percentage and honors both zoom limits', () => {
  assert.equal(fitPageWidth(270, 48), 222);
  assert.equal(fitPageWidth(2000, 48), 1300);
  assert.equal(pageNaturalWidth(612), 816);
  assert.equal(zoomStep('fit', 1, 67.005), 75);
  assert.equal(zoomStep('fit', -1, 88), 75);
  assert.equal(zoomStep('fit', -1, 20), 'fit');
  assert.equal(zoomStep(300, 1, 67), 300);
  assert.equal(zoomStep(25, -1, 67), 25);
  assert.equal(zoomStep(125, 'fit', 67), 'fit');
});

test('keeps the same page coordinates centered when its dimensions change', () => {
  const initial = { number: 4, left: 24, top: 100, width: 320, height: 400 };
  const anchor = pageAnchor(initial, 104, 340);
  assert.deepEqual(anchor, { page: 4, x: 0.25, y: 0.6 });
  const enlarged = { number: 4, left: 24, top: 200, width: 640, height: 800 };
  assert.deepEqual(scrollForAnchor(enlarged, anchor, { width: 200, height: 400 }), { left: 84, top: 480 });
});
