import { describe, expect, it } from 'vitest';
import { buildSuggestedLanes } from '../src/core/execution-lanes-planner';

describe('buildSuggestedLanes', () => {
  it('orders chains into sequential steps and keeps unconnected tickets in step 1', () => {
    const res = buildSuggestedLanes(
      ['PAY-1', 'PAY-2', 'PAY-3', 'DOC-9'],
      [
        {
          issueA: 'PAY-1',
          issueB: 'PAY-2',
          verdict: 'ordering_dependency',
          direction: 'a_before_b',
          entityKey: 'customer.plan_id',
        },
        {
          issueA: 'PAY-2',
          issueB: 'PAY-3',
          verdict: 'ordering_dependency',
          direction: 'a_before_b',
          entityKey: 'customer.plan_id',
        },
      ],
    );

    expect(res.cycles).toEqual([]);
    expect(res.unconnected).toEqual(['DOC-9']);
    expect(res.steps).toEqual([
      { step: 1, tickets: ['PAY-1', 'DOC-9'] },
      { step: 2, tickets: ['PAY-2'] },
      { step: 3, tickets: ['PAY-3'] },
    ]);
  });

  it('detects cycles and flags duplicate work groups', () => {
    const res = buildSuggestedLanes(
      ['A-1', 'A-2', 'D-1', 'D-2'],
      [
        {
          issueA: 'A-1',
          issueB: 'A-2',
          verdict: 'conflict',
          direction: 'a_before_b',
          entityKey: 'x.y',
        },
        {
          issueA: 'A-2',
          issueB: 'A-1',
          verdict: 'conflict',
          direction: 'a_before_b',
          entityKey: 'x.z',
        },
        {
          issueA: 'D-1',
          issueB: 'D-2',
          verdict: 'duplicate_work',
          direction: 'none',
          entityKey: 'invoice.pdf',
        },
      ],
    );

    expect(res.cycles).toEqual(['A-1', 'A-2']);
    expect(res.duplicateGroups).toEqual([['D-1', 'D-2']]);
  });

  it('never places undirected conflicting tickets in the same step', () => {
    const res = buildSuggestedLanes(
      ['T-1', 'T-2'],
      [
        {
          issueA: 'T-1',
          issueB: 'T-2',
          verdict: 'conflict',
          direction: 'none',
          entityKey: 'customer.tier',
        },
      ],
    );

    expect(res.steps).toEqual([
      { step: 1, tickets: ['T-1'] },
      { step: 2, tickets: ['T-2'] },
    ]);
  });
});
