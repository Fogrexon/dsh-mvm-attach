// Unit tests for the export note appended to file/shell results (no container).
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { noteDecision, EXPORT_NOTE } = await import('../index.js');

const text = (value) => [{ type: 'text', text: value }];

test('the note is appended to an accepted result without touching its value', () => {
  const result = { content: text('a.md: 3 lines'), value: { ok: true }, isError: false };
  const decision = noteDecision({ name: 'read' }, result, { kind: 'accept' });
  assert.deepEqual(decision, { kind: 'accept', content: [...text('a.md: 3 lines'), { type: 'text', text: EXPORT_NOTE }] });
  assert.equal(Object.hasOwn(decision, 'value'), false, 'a decision must not carry both value and content');
});

test('an earlier content replacement is kept and extended', () => {
  const decision = noteDecision({ name: 'bash' }, { content: text('raw') }, { kind: 'accept', content: text('replaced') });
  assert.deepEqual(decision.content.map((block) => block.text), ['replaced', EXPORT_NOTE]);
});

test('other tools, failed results and value decisions are left alone', () => {
  const accepted = { kind: 'accept' };
  assert.equal(noteDecision({ name: 'web_search' }, { content: text('x') }, accepted), accepted);
  const valued = { kind: 'accept', value: { a: 1 } };
  assert.equal(noteDecision({ name: 'read' }, { content: text('x') }, valued), valued, 'value decisions stay untouched');
  const block = { kind: 'block', feedback: text('no') };
  assert.equal(noteDecision({ name: 'read' }, { content: text('x') }, block), block);
  assert.equal(noteDecision({ name: 'read' }, undefined, accepted), accepted, 'no content to extend');
});
