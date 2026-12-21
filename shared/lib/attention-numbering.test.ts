import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assignDisplayNumbers, type AttentionItem } from './attention.ts';

describe('assignDisplayNumbers', () => {
  it('keeps survivor numbers and gives a new item the lowest free number', () => {
    const item = (id: string, displayNumber: number): AttentionItem => ({
      id, kind: 'incident', since: 0, summary: '', evidence: [], commands: [], displayNumber,
    });
    assert.deepEqual(
      assignDisplayNumbers([item('A', 1), item('B', 2), item('C', 3)], [item('A', 1), item('C', 3), { ...item('D', 0), displayNumber: undefined }]),
      [item('A', 1), item('C', 3), item('D', 2)],
    );
  });

  it('keeps the first survivor when previous numbers are duplicated', () => {
    const item = (id: string, displayNumber: number): AttentionItem => ({
      id, kind: 'incident', since: 0, summary: '', evidence: [], commands: [], displayNumber,
    });
    assert.deepEqual(
      assignDisplayNumbers([item('A', 1), item('B', 1)], [item('A', 1), item('B', 1), { ...item('C', 0), displayNumber: undefined }]),
      [item('A', 1), item('B', 2), item('C', 3)],
    );
  });
});
