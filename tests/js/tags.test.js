// Run: node --test tests/js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ctx = vm.createContext({});
vm.runInContext(fs.readFileSync(path.join(__dirname, '../../static/js/tags.js'), 'utf8'), ctx);

test('parseTagInput splits, trims and drops blanks', () => {
  assert.deepEqual([...ctx.parseTagInput(' a, b ,, c ')], ['a', 'b', 'c']);
});

test('bulkTagResult adds without case-insensitive duplicates', () => {
  assert.deepEqual([...ctx.bulkTagResult(['Action'], ['action', 'Drama', 'drama'], [])], ['Action', 'Drama']);
  assert.deepEqual([...ctx.bulkTagResult(undefined, ['x'], [])], ['x']);
});

test('bulkTagResult removes case-insensitively', () => {
  assert.deepEqual([...ctx.bulkTagResult(['Action', 'Drama'], [], ['ACTION'])], ['Drama']);
});
