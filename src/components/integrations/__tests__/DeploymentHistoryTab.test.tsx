import React from 'react';
import { render, screen, waitFor, act, within } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { DeploymentHistoryTab } from '../DeploymentHistoryTab';
import { integrationService } from '@/lib/integrationService';
import type { Detection, DeploymentRecord } from '@/types';

const detection = { id: 'd1', version: 3 } as Detection;
let sequence = 0;

/** Records are numbered in the order they happened: each call is later than the one before. */
function record(action: string, status: string, overrides: Record<string, unknown> = {}): DeploymentRecord {
  sequence += 1;
  return {
    id: `dep-${sequence}`,
    integration_id: 'int-1',
    detection_id: 'd1',
    action,
    status,
    vendor_rule_id: 'rule-42',
    query_language: 'Lucene',
    detection_version: 2,
    duration_ms: null,
    created_at: new Date(Date.UTC(2026, 8, 1, 0, sequence)).toISOString(),
    ...overrides,
  } as unknown as DeploymentRecord;
}

/** The "Deployment targets" card, so history rows below it do not count. */
async function targets() {
  const list = (await screen.findByText('Deployment targets')).closest('section') as HTMLElement;
  return within(within(list).getByRole('list'));
}

async function renderWith(records: DeploymentRecord[]) {
  vi.spyOn(integrationService, 'getDeploymentHistory').mockResolvedValue(records);
  render(<DeploymentHistoryTab detection={detection} />);
  return targets();
}

describe('DeploymentHistoryTab', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(integrationService, 'listIntegrations').mockResolvedValue([
      { id: 'int-1', name: 'Elastic Lab', provider: 'elastic' },
    ] as never);
  });

  it('a removed rule says so', async () => {
    const target = await renderWith([record('create', 'success'), record('delete', 'success')]);

    expect(target.getByText('Removed from SIEM').className).toContain('bg-surface-container-highest');
    expect(target.queryByText('Success')).toBeNull();
    expect(target.getByText('Deployed version').nextElementSibling?.textContent).toBe('—');
    expect(target.queryByText(/Behind/)).toBeNull();
  });

  it('a removed rule stays removed after a later enable record', async () => {
    const target = await renderWith([record('delete', 'success'), record('enable', 'success')]);

    expect(target.getByText('Removed from SIEM')).toBeTruthy();
    expect(target.getByText('Deployed version').nextElementSibling?.textContent).toBe('—');
  });

  it('shows a later failure on a removed rule without claiming a deployed version', async () => {
    const target = await renderWith([record('delete', 'success'), record('create', 'failed')]);

    expect(target.getByText('Failed')).toBeTruthy();
    expect(target.getByText('Deployed version').nextElementSibling?.textContent).toBe('—');
  });

  it('reads an older delete record with no details', async () => {
    const bare = record('delete', 'success', {
      vendor_rule_id: null, query_language: null, detection_version: null,
    });
    const target = await renderWith([bare]);

    expect(target.getByText('Removed from SIEM')).toBeTruthy();
  });

  it('a stopped update stays in the history and leaves the target as it was', async () => {
    const target = await renderWith([
      record('create', 'success'),
      record('update', 'failed', { response: { verification: 'not_applied' } }),
    ]);

    expect(target.getByText('Success')).toBeTruthy();
    expect(target.queryByText('Stopped')).toBeNull();
    expect(screen.getByText('Stopped')).toBeTruthy();
    expect(screen.queryByText(/failed/i)).toBeNull();
  });

  it('an update whose outcome is unknown is still a failure on the target', async () => {
    const target = await renderWith([
      record('create', 'success'),
      record('update', 'failed', { response: { verification: 'unverified' } }),
    ]);

    expect(target.getByText('Failed')).toBeTruthy();
  });

  it('a rule deleted without a link says removed and deleted, not rolled back', async () => {
    const target = await renderWith([record('create', 'rolled_back')]);

    expect(target.getByText('Removed from SIEM')).toBeTruthy();
    expect(screen.getByText('Deleted')).toBeTruthy();
    expect(screen.queryByText(/rolled back/i)).toBeNull();
  });

  it('lists enable, disable and delete beside the update', async () => {
    await renderWith([
      record('update', 'success'), record('disable', 'success'), record('enable', 'success'), record('delete', 'success'),
    ]);

    for (const verb of ['Updated', 'Disabled', 'Enabled', 'Removed']) expect(screen.getByText(verb)).toBeTruthy();
  });

  it('a rule created again after removal is shown as deployed', async () => {
    const target = await renderWith([
      record('create', 'success'), record('delete', 'success'), record('create', 'success'),
    ]);

    expect(target.queryByText('Removed from SIEM')).toBeNull();
    expect(target.getByText('Success')).toBeTruthy();
    expect(target.getByText('v2')).toBeTruthy();
    expect(target.getByText('Behind v3')).toBeTruthy();
  });

  it('counts successful changes, not successful deploys', async () => {
    await renderWith([record('create', 'success'), record('delete', 'success')]);

    expect(screen.getByText('2 successful changes')).toBeTruthy();
    expect(screen.queryByText(/succeeded/)).toBeNull();
  });

  it('counts one successful change in the singular', async () => {
    await renderWith([record('create', 'success')]);

    expect(screen.getByText('1 successful change')).toBeTruthy();
  });

  it('shows the live rule when another rule on the same connection was deleted', async () => {
    const target = await renderWith([
      record('create', 'success', { vendor_rule_id: 'rule-live', detection_version: 3 }),
      record('create', 'success', { vendor_rule_id: 'rule-gone', detection_version: 2 }),
      record('delete', 'success', { vendor_rule_id: 'rule-gone', detection_version: 2 }),
    ]);

    expect(target.queryByText('Removed from SIEM')).toBeNull();
    expect(target.getByText('Success')).toBeTruthy();
    expect(target.getByText('Created')).toBeTruthy();
    expect(target.getByText('v3')).toBeTruthy();
    expect(target.getByText('rule-live')).toBeTruthy();
  });

  it('keeps a rule that was only disabled when another one is deleted', async () => {
    const target = await renderWith([
      record('disable', 'success', { vendor_rule_id: 'rule-live' }),
      record('delete', 'success', { vendor_rule_id: 'rule-gone' }),
    ]);

    expect(target.queryByText('Removed from SIEM')).toBeNull();
    expect(target.getByText('Disabled')).toBeTruthy();
    expect(target.getByText('rule-live')).toBeTruthy();
  });

  it('says removed once every rule on the connection is deleted', async () => {
    const target = await renderWith([
      record('create', 'success', { vendor_rule_id: 'rule-a' }),
      record('create', 'success', { vendor_rule_id: 'rule-b' }),
      record('delete', 'success', { vendor_rule_id: 'rule-a' }),
      record('delete', 'success', { vendor_rule_id: 'rule-b' }),
    ]);

    expect(target.getByText('Removed from SIEM')).toBeTruthy();
    expect(target.getByText('Deployed version').nextElementSibling?.textContent).toBe('—');
  });

  it('applies a delete without a rule ID to the rule of the record before it', async () => {
    const target = await renderWith([
      record('create', 'success', { vendor_rule_id: 'rule-live', detection_version: 3 }),
      record('create', 'success', { vendor_rule_id: 'rule-gone' }),
      record('delete', 'success', { vendor_rule_id: null }),
    ]);

    expect(target.queryByText('Removed from SIEM')).toBeNull();
    expect(target.getByText('v3')).toBeTruthy();
    expect(target.getByText('rule-live')).toBeTruthy();
  });

  it('removes only the connection whose rule was deleted, of two for the same SIEM', async () => {
    vi.spyOn(integrationService, 'listIntegrations').mockResolvedValue([
      { id: 'int-1', name: 'Elastic Lab', provider: 'elastic' },
      { id: 'int-2', name: 'Elastic Prod', provider: 'elastic' },
    ] as never);
    const target = await renderWith([
      record('create', 'success'),
      record('create', 'success', { integration_id: 'int-2' }),
      record('delete', 'success'),
    ]);
    const row = (name: string) => within(target.getByText(name).closest('li') as HTMLElement);

    expect(row('Elastic Lab').getByText('Removed from SIEM')).toBeTruthy();
    expect(row('Elastic Prod').queryByText('Removed from SIEM')).toBeNull();
    expect(row('Elastic Prod').getByText('v2')).toBeTruthy();
  });

  it('shows the new detection when it changes while a reload is running', async () => {
    let finishEarlier!: (records: DeploymentRecord[]) => void;
    const history = vi.spyOn(integrationService, 'getDeploymentHistory')
      .mockResolvedValueOnce([record('create', 'success')])
      .mockReturnValueOnce(new Promise((resolve) => { finishEarlier = resolve; }))
      .mockResolvedValueOnce([record('create', 'success', { detection_id: 'd2', vendor_rule_id: 'rule-99' })]);
    const other = { id: 'd2', version: 3 } as Detection;
    const { rerender } = render(<DeploymentHistoryTab detection={detection} refreshKey={0} />);
    await screen.findByText('Deployment targets');

    rerender(<DeploymentHistoryTab detection={detection} refreshKey={1} />);
    rerender(<DeploymentHistoryTab detection={other} refreshKey={1} />);
    await waitFor(() => expect(history).toHaveBeenCalledTimes(3));
    await screen.findByText('rule-99');

    await act(async () => finishEarlier([record('delete', 'success')]));
    expect(screen.getByText('rule-99')).toBeTruthy();
    expect(screen.queryByText('Removed from SIEM')).toBeNull();
  });

  it('a failed delete does not say removed', async () => {
    const target = await renderWith([record('create', 'success'), record('delete', 'failed')]);

    expect(target.queryByText('Removed from SIEM')).toBeNull();
    expect(target.getByText('Failed')).toBeTruthy();
    expect(target.getByText('v2')).toBeTruthy();
  });

  it('a new refreshKey reloads the history without showing the loading skeleton again', async () => {
    const created = record('create', 'success');
    let finish!: (records: DeploymentRecord[]) => void;
    const history = vi.spyOn(integrationService, 'getDeploymentHistory')
      .mockResolvedValueOnce([created])
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const { container, rerender } = render(<DeploymentHistoryTab detection={detection} refreshKey={0} />);
    await screen.findByText('Deployment targets');

    rerender(<DeploymentHistoryTab detection={detection} refreshKey={1} />);
    await waitFor(() => expect(history).toHaveBeenCalledTimes(2));
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    expect(screen.getByText('Deployment targets')).toBeTruthy();

    await act(async () => finish([created, record('delete', 'success')]));
    expect((await targets()).getByText('Removed from SIEM')).toBeTruthy();
  });

  it('keeps the last known history when a reload fails', async () => {
    const history = vi.spyOn(integrationService, 'getDeploymentHistory')
      .mockResolvedValueOnce([record('create', 'success')])
      .mockRejectedValueOnce(new Error('offline'));
    const { rerender } = render(<DeploymentHistoryTab detection={detection} refreshKey={0} />);
    await screen.findByText('Deployment targets');

    rerender(<DeploymentHistoryTab detection={detection} refreshKey={1} />);
    await waitFor(() => expect(history).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect((await targets()).getByText('Success')).toBeTruthy();
  });

  it('ignores a late response from an earlier reload', async () => {
    const created = record('create', 'success');
    const removed = record('delete', 'success');
    let finishEarlier!: (records: DeploymentRecord[]) => void;
    const history = vi.spyOn(integrationService, 'getDeploymentHistory')
      .mockResolvedValueOnce([created])
      .mockReturnValueOnce(new Promise((resolve) => { finishEarlier = resolve; }))
      .mockResolvedValueOnce([created, removed]);
    const { rerender } = render(<DeploymentHistoryTab detection={detection} refreshKey={0} />);
    await screen.findByText('Deployment targets');

    rerender(<DeploymentHistoryTab detection={detection} refreshKey={1} />);
    rerender(<DeploymentHistoryTab detection={detection} refreshKey={2} />);
    await waitFor(() => expect(history).toHaveBeenCalledTimes(3));
    await screen.findByText('Removed from SIEM');

    await act(async () => finishEarlier([created]));
    expect((await targets()).getByText('Removed from SIEM')).toBeTruthy();
  });
});
