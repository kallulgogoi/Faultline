import { describe, expect, it } from 'vitest';
import {
  checkIssuePermission,
  checkUserIsAdmin,
  filterVisibleIssueIds,
  type JiraRequester,
  validateIssueId,
  validateNonEmptyText,
  validateProjectKeys,
} from '../src/jira/jira-permission-guard';

describe('permission layer', () => {
  it('bulk visibility check handles allowed, mixed, denied, and API error (fails closed)', async () => {
    const allowedReq: JiraRequester = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ issues: [{ id: '1001' }, { id: '1002' }] }),
      });
    expect(await filterVisibleIssueIds(['1001', '1002'], allowedReq)).toEqual(
      new Set(['1001', '1002']),
    );

    const mixedReq: JiraRequester = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ issues: [{ id: '1001' }] }),
      });
    expect(await filterVisibleIssueIds(['1001', '1002'], mixedReq)).toEqual(
      new Set(['1001']),
    );

    const deniedReq: JiraRequester = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ issues: [] }),
      });
    expect(await filterVisibleIssueIds(['1001', '1002'], deniedReq)).toEqual(
      new Set(),
    );

    const errorStatusReq: JiraRequester = () =>
      Promise.resolve({
        ok: false,
        status: 500,
        json: () => Promise.resolve({}),
      });
    expect(await filterVisibleIssueIds(['1001'], errorStatusReq)).toEqual(
      new Set(),
    );

    const throwingReq: JiraRequester = () =>
      Promise.reject(new Error('network down'));
    expect(await filterVisibleIssueIds(['1001'], throwingReq)).toEqual(
      new Set(),
    );
  });

  it('admin and issue permission checks fail closed on denied or error', async () => {
    const adminOk: JiraRequester = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            permissions: { ADMINISTER_PROJECTS: { havePermission: true } },
          }),
      });
    expect(await checkUserIsAdmin('PAY', adminOk)).toBe(true);

    const adminDenied: JiraRequester = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            permissions: {
              ADMINISTER: { havePermission: false },
              ADMINISTER_PROJECTS: { havePermission: false },
            },
          }),
      });
    expect(await checkUserIsAdmin('PAY', adminDenied)).toBe(false);

    const apiErr: JiraRequester = () => Promise.reject(new Error('boom'));
    expect(await checkUserIsAdmin('PAY', apiErr)).toBe(false);
    expect(await checkIssuePermission('1001', 'LINK_ISSUES', apiErr)).toBe(
      false,
    );
  });

  it('validates issue IDs, project keys, and text lengths', () => {
    expect(validateIssueId(' 10041 ')).toBe('10041');
    expect(() => validateIssueId('bad id!')).toThrow();
    expect(validateProjectKeys([' pay ', 'MOB'])).toEqual(['PAY', 'MOB']);
    expect(() => validateProjectKeys(['bad-key'])).toThrow();
    expect(validateNonEmptyText(' hello ', 20)).toBe('hello');
    expect(() => validateNonEmptyText('   ', 20)).toThrow();
  });
});
