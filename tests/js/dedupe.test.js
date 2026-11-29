// Run: node --test tests/js
// Loads the classic browser script into a vm context, since it shares a global scope.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function load(entries) {
  const ctx = vm.createContext({ entries, URL });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../static/js/dedupe.js'), 'utf8'), ctx);
  return ctx;
}

const lib = [
  { id: 'a', title: 'Berserk', altTitles: ['ベルセルク'], link: 'https://www.example.com/series/1/', anilistId: 30002 },
  { id: 'b', title: 'Café Latte', muId: 77 },
];

test('matches by AniList id, MU id, link, title, alt title', () => {
  const c = load(lib);
  assert.equal(c.findDuplicate({ title: 'x', anilistId: 30002 }).reason, 'same AniList id');
  assert.equal(c.findDuplicate({ title: 'x', muId: 77 }).entry.id, 'b');
  assert.equal(c.findDuplicate({ title: 'x', link: 'http://example.com/series/1' }).reason, 'same link');
  assert.equal(c.findDuplicate({ title: 'BERSERK!' }).reason, 'same title');
  assert.equal(c.findDuplicate({ title: 'x', altTitles: ['ベルセルク'] }).entry.id, 'a');
});

test('ignores accents and punctuation', () => {
  assert.equal(load(lib).findDuplicate({ title: 'cafe latte' }).entry.id, 'b');
});

test('no false positives, and excludeId skips the entry being edited', () => {
  const c = load(lib);
  assert.equal(c.findDuplicate({ title: 'Vagabond' }), null);
  assert.equal(c.findDuplicate({ title: 'Berserk' }, 'a'), null);
});
