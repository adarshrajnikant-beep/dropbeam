import assert from 'node:assert/strict';
import { test } from 'node:test';
import { trimHistory } from '../public/js/history.js';

function makeContainer(items) {
  return {
    items,
    get children() { return this.items; },
    get lastElementChild() { return this.items.at(-1); },
  };
}

test('history trimming removes oldest entries and lets callers release resources', () => {
  const container = makeContainer(['newest', 'middle', 'oldest'].map((name) => ({
    name,
    remove() { container.items.splice(container.items.indexOf(this), 1); },
  })));
  const removed = [];
  trimHistory(container, 2, (item) => removed.push(item.name));
  assert.deepEqual(container.items.map(({ name }) => name), ['newest', 'middle']);
  assert.deepEqual(removed, ['oldest']);
});

test('history limit zero removes every entry and invalid limits are rejected', () => {
  const item = { remove() { container.items.splice(container.items.indexOf(this), 1); } };
  const container = makeContainer([item]);
  trimHistory(container, 0);
  assert.deepEqual(container.items, []);
  assert.throws(() => trimHistory(container, -1), /non-negative/);
});
