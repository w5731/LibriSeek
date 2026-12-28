'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'keyboard.js'), 'utf8');
const sandbox = { window: {} };
vm.runInNewContext(src, sandbox);

const caret = sandbox.window.Keyboard && sandbox.window.Keyboard.caret;
assert.ok(caret, 'Keyboard.caret helper should be exposed');

// clamp
assert.strictEqual(caret.clamp('刘慈欣', -5), 0);
assert.strictEqual(caret.clamp('刘慈欣', 0), 0);
assert.strictEqual(caret.clamp('刘慈欣', 2), 2);
assert.strictEqual(caret.clamp('刘慈欣', 99), 3);
assert.strictEqual(caret.clamp('刘慈欣', undefined), 3);
assert.strictEqual(caret.clamp('刘慈欣', Infinity), 3);

const plain = (obj) => ({ ...obj });

// split
assert.deepStrictEqual(plain(caret.split('刘慈欣 三体', 0)), { before: '', after: '刘慈欣 三体', caret: 0, length: 6 });
assert.deepStrictEqual(plain(caret.split('刘慈欣 三体', 2)), { before: '刘慈', after: '欣 三体', caret: 2, length: 6 });
assert.deepStrictEqual(plain(caret.split('刘慈欣 三体', 6)), { before: '刘慈欣 三体', after: '', caret: 6, length: 6 });

// insert in middle, start, end, and with maxLen
assert.deepStrictEqual(plain(caret.insert('刘欣', 1, '慈', 60)), { text: '刘慈欣', caret: 2 });
assert.deepStrictEqual(plain(caret.insert('三体', 0, '刘慈欣 ', 60)), { text: '刘慈欣 三体', caret: 4 });
assert.deepStrictEqual(plain(caret.insert('abcd', 2, 'XYZ', 5)), { text: 'abXcd', caret: 3 });
assert.deepStrictEqual(plain(caret.insert('abcde', 2, 'XYZ', 5)), { text: 'abcde', caret: 2 });

// backspace at start, middle, end
assert.deepStrictEqual(plain(caret.backspace('刘慈欣', 0)), { text: '刘慈欣', caret: 0 });
assert.deepStrictEqual(plain(caret.backspace('刘慈欣', 2)), { text: '刘欣', caret: 1 });
assert.deepStrictEqual(plain(caret.backspace('刘慈欣', 3)), { text: '刘慈', caret: 2 });

// deleteForward at start, middle, end
assert.deepStrictEqual(plain(caret.deleteForward('刘慈欣', 0)), { text: '慈欣', caret: 0 });
assert.deepStrictEqual(plain(caret.deleteForward('刘慈欣', 1)), { text: '刘欣', caret: 1 });
assert.deepStrictEqual(plain(caret.deleteForward('刘慈欣', 3)), { text: '刘慈欣', caret: 3 });

// surrogate pair (emoji / CJK ext B) safety
const ext = '𠀀书';
assert.deepStrictEqual(plain(caret.split(ext, 1)), { before: '𠀀', after: '书', caret: 1, length: 2 });
assert.deepStrictEqual(plain(caret.insert(ext, 1, '好', 10)), { text: '𠀀好书', caret: 2 });
assert.deepStrictEqual(plain(caret.backspace(ext, 1)), { text: '书', caret: 0 });
assert.deepStrictEqual(plain(caret.deleteForward(ext, 0)), { text: '书', caret: 0 });

console.log('CARET TESTS OK');
