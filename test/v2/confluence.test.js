'use strict';
const test = require('node:test');
const assert = require('node:assert');
const demo = require('../../v2/demo');
const v2conf = require('../../v2/confluence');

test('V2 Confluence page is built from a snapshot, escaped, with grade and every category', () => {
  const snap = demo.assessment({ period: '7d', weights: require('../../v2/defaults/weights.json') });
  snap.target.label = 'SRV<1>&';
  const html = v2conf.buildV2Storage(snap);
  assert.ok(html.includes('SRV&lt;1&gt;&amp;'));
  assert.ok(!html.includes('SRV<1>'));
  for (const c of snap.result.categories) assert.ok(html.includes(c.name.replace(/&/g, '&amp;')), c.name);
  assert.match(v2conf.titleOf(snap), /^SQL Server \{\{SEQ\}\}\. Q\d \d{4} V2 /);
});
