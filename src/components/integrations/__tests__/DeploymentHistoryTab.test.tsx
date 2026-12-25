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

  it('a rule created again after removal is shown as deployed', async () => {
    const target = await renderWith([
      record('create', 'success'), record('delete', 'success'), record('create', 'success'),
    ]);

    expect(target.queryByText('Removed from SIEM')).toBeNull();
    expect(target.getByText('Success')).toBeTruthy();
    expect(target.getByText('v2')).toBeTruthy();
    expect(target.getByText('Behind v3')).toBeTruthy();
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
