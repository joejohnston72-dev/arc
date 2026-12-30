import assert from 'node:assert/strict';
import { pushRow, describe, MAX } from '../../workout/tapLog.js';
import { SKIP_KEYS } from '../../workout/exportData.js';

const rows = [];
for (let i = 0; i < MAX + 20; i++) pushRow(rows, i);
assert.equal(rows.length, MAX);
assert.equal(rows.at(-1), MAX + 19);

assert.equal(describe({ tagName: 'BUTTON', id: '', className: 'set-check done' }), 'button.set-check');
assert.equal(describe({ tagName: 'INPUT', id: 'epSearch', className: 'ep-search', value: 'secret' }), 'input#epSearch');
assert.equal(describe(null), '');
assert.ok(SKIP_KEYS.has('tap-log'));
console.log('tap-log ok');
