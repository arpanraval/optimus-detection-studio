import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NativeDetectionBindings } from '../NativeDetectionBindings';
import { nativeSiemService } from '@/services/nativeSiemService';
import { integrationService } from '@/lib/integrationService';

const { fetchBindings, fetchSnapshots } = vi.hoisted(() => ({ fetchBindings: vi.fn(), fetchSnapshots: vi.fn() }));
vi.mock('@/lib/supabaseClient', () => ({
  supabase: { from: () => ({ select: () => ({ eq: (_column: string, id: string) => fetchBindings(id), in: () => fetchSnapshots() }) }) },
}));

const binding = (overrides: Record<string, unknown> = {}) => ({
  id: 'b1',
  vendor_rule_id: 'rule-42',
  binding_status: 'active',
  availability: 'present',
  observed_enabled: false,
  last_seen_at: '2026-09-15T10:00:00Z',
  provider: 'elastic',
  integrations: { name: 'Elastic Lab' },
  ...overrides,
});
const rows = (overrides: Record<string, unknown> = {}) => ({ data: [binding(overrides)], error: null });

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const content = {
  name: 'Rule',
  description: 'A rule.',
  query: 'process.name : "x"',
  language: 'Lucene',
  severity: 'Medium',
  enabled: false,
  config: {},
};
const preview = {
  binding: {
    id: 'b1', detection_id: 'd1', integration_id: 'int-1', vendor_rule_id: 'rule-42',
    availability: 'present', binding_status: 'active', last_seen_at: '2026-09-15T10:00:00Z',
  },
  baseline: content,
  local: content,
  remote: content,
  drift: 'in_sync',
  remoteHash: 'hash-1',
  localVersion: 1,
  writesEnabled: true,
  capabilities: { update: null, enable: null, disable: null, delete: null },
};

const time = (iso: string) => new Date(iso).toLocaleString();

async function openAndConfirm(action: string) {
  fireEvent.click(await screen.findByRole('button', { name: /Production comparison/ }));
  fireEvent.click(await screen.findByRole('button', { name: action }));
  fireEvent.click(screen.getByRole('button', { name: action.startsWith('Delete') ? 'Delete rule' : /^Confirm$/ }));
}

describe('NativeDetectionBindings', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    fetchBindings.mockReset();
    vi.spyOn(nativeSiemService, 'preview').mockResolvedValue(preview as never);
    vi.spyOn(nativeSiemService, 'revisions').mockResolvedValue([] as never);
  });

  it('links to the rule in Elastic, and only when its address there is known', async () => {
    fetchBindings.mockResolvedValue(rows({
      latest_remote_snapshot_id: 's1',
      integrations: { name: 'Elastic Lab', config: { host: 'kibana.example', port: 443, spaceId: 'soc' } },
    }));
    fetchSnapshots.mockResolvedValue({ data: [{ id: 's1', rule_uuid: 'uuid-1' }], error: null });
    const { unmount } = render(<NativeDetectionBindings detectionId="d1" />);
    const link = await screen.findByRole('link', { name: /Open in Elastic/ });
    expect(link.getAttribute('href')).toMatch(/^https:\/\/kibana\.example\/s\/soc\/app\/security\/rules\/id\/uuid-1$/);
    unmount();

    fetchSnapshots.mockResolvedValue({ data: null, error: { message: 'no' } });
    render(<NativeDetectionBindings detectionId="d1" />);
    expect(await screen.findByText('rule-42')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Open in/ })).toBeNull();
  });

  it.each([
    {
      name: 'the header updates after a rule is enabled',
      button: 'Enable rule in Elastic Lab',
      method: 'toggleVendorRule' as const,
      after: { observed_enabled: true, last_seen_at: '2026-09-16T11:00:00Z' },
      state: 'Enabled in Elastic Lab',
    },
    {
      name: 'the header updates after a rule is deleted',
      button: 'Delete rule from Elastic Lab',
      method: 'deleteVendorRule' as const,
      after: { availability: 'missing' },
      state: 'Not found in Elastic Lab',
    },
  ])('$name', async ({ button, method, after, state }) => {
    const reload = deferred();
    fetchBindings.mockResolvedValueOnce(rows()).mockReturnValueOnce(reload.promise);
    vi.spyOn(integrationService, method).mockResolvedValue(undefined as never);
    const onChanged = vi.fn();
    render(<NativeDetectionBindings detectionId="d1" onChanged={onChanged} />);

    await openAndConfirm(button);
    await waitFor(() => expect(fetchBindings).toHaveBeenCalledTimes(2));
    expect(onChanged).toHaveBeenCalledTimes(1);
    // Still the last known data, with the panel open, while the reload is in flight.
    expect(screen.getByText('Disabled in Elastic Lab')).toBeTruthy();
    expect(screen.getByRole('button', { name: button })).toBeTruthy();

    await act(async () => reload.resolve(rows(after)));
    expect(screen.getByText(state)).toBeTruthy();
    expect(screen.getByText(time(rows(after).data[0].last_seen_at))).toBeTruthy();
    expect(screen.getByRole('button', { name: /Production comparison/ }).getAttribute('aria-expanded')).toBe('true');
  });

  it('reads the bindings again on a new refreshKey, keeping what is shown', async () => {
    const reload = deferred();
    fetchBindings.mockResolvedValueOnce(rows()).mockReturnValueOnce(reload.promise);
    const { rerender } = render(<NativeDetectionBindings detectionId="d1" refreshKey={0} />);
    await screen.findByText('Disabled in Elastic Lab');

    rerender(<NativeDetectionBindings detectionId="d1" refreshKey={1} />);
    await waitFor(() => expect(fetchBindings).toHaveBeenCalledTimes(2));
    expect(screen.getByText('Disabled in Elastic Lab')).toBeTruthy();

    await act(async () => reload.resolve(rows({ observed_enabled: true })));
    expect(screen.getByText('Enabled in Elastic Lab')).toBeTruthy();
  });

  it('reads once when its own change also bumps the refreshKey', async () => {
    fetchBindings.mockResolvedValue(rows());
    vi.spyOn(integrationService, 'toggleVendorRule').mockResolvedValue(undefined as never);
    const Page = () => {
      const [version, setVersion] = React.useState(0);
      return (
        <NativeDetectionBindings detectionId="d1" refreshKey={version} onChanged={() => setVersion((v) => v + 1)} />
      );
    };
    render(<Page />);

    await openAndConfirm('Enable rule in Elastic Lab');
    await waitFor(() => expect(fetchBindings).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(fetchBindings).toHaveBeenCalledTimes(2);
  });

  it('shows the new detection when it changes while a reload is running', async () => {
    const reload = deferred();
    fetchBindings
      .mockResolvedValueOnce(rows())
      .mockReturnValueOnce(reload.promise)
      .mockResolvedValueOnce(rows({ id: 'b2', vendor_rule_id: 'rule-99' }));
    const { rerender } = render(<NativeDetectionBindings detectionId="d1" refreshKey={0} />);
    await screen.findByText('rule-42');

    rerender(<NativeDetectionBindings detectionId="d1" refreshKey={1} />);
    rerender(<NativeDetectionBindings detectionId="d2" refreshKey={1} />);
    await screen.findByText('rule-99');

    await act(async () => reload.resolve(rows()));
    expect(screen.getByText('rule-99')).toBeTruthy();
    expect(screen.queryByText('rule-42')).toBeNull();
    expect(fetchBindings).toHaveBeenLastCalledWith('d2');
  });

  it('reloads after an action whose result is uncertain', async () => {
    fetchBindings.mockResolvedValue(rows());
    vi.spyOn(integrationService, 'deleteVendorRule').mockRejectedValue(new Error('Deletion could not be verified'));
    const onChanged = vi.fn();
    render(<NativeDetectionBindings detectionId="d1" onChanged={onChanged} />);

    await openAndConfirm('Delete rule from Elastic Lab');
    await waitFor(() => expect(fetchBindings).toHaveBeenCalledTimes(2));
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Deletion could not be verified')).toBeTruthy();
  });

  it('does not reload after a cancel', async () => {
    fetchBindings.mockResolvedValue(rows());
    const onChanged = vi.fn();
    render(<NativeDetectionBindings detectionId="d1" onChanged={onChanged} />);

    fireEvent.click(await screen.findByRole('button', { name: /Production comparison/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete rule from Elastic Lab' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(fetchBindings).toHaveBeenCalledTimes(1);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('keeps the last known data when a reload fails', async () => {
    fetchBindings.mockResolvedValueOnce(rows()).mockResolvedValue({ data: null, error: { message: 'offline' } });
    vi.spyOn(integrationService, 'toggleVendorRule').mockResolvedValue(undefined as never);
    render(<NativeDetectionBindings detectionId="d1" />);

    await openAndConfirm('Enable rule in Elastic Lab');
    await waitFor(() => expect(fetchBindings).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(screen.getByText('Disabled in Elastic Lab')).toBeTruthy();
    expect(screen.queryByText(/Could not load production bindings/)).toBeNull();
  });

  it('ignores a late response from an earlier reload', async () => {
    const earlier = deferred();
    fetchBindings
      .mockResolvedValueOnce(rows())
      .mockReturnValueOnce(earlier.promise)
      .mockResolvedValueOnce(rows({ observed_enabled: true }));
    vi.spyOn(integrationService, 'toggleVendorRule').mockResolvedValue(undefined as never);
    render(<NativeDetectionBindings detectionId="d1" />);

    await openAndConfirm('Enable rule in Elastic Lab');
    await waitFor(() => expect(fetchBindings).toHaveBeenCalledTimes(2));
    fireEvent.click(await screen.findByRole('button', { name: 'Enable rule in Elastic Lab' }));
    fireEvent.click(screen.getByRole('button', { name: /^Confirm$/ }));
    await screen.findByText('Enabled in Elastic Lab');

    await act(async () => earlier.resolve(rows()));
    expect(screen.getByText('Enabled in Elastic Lab')).toBeTruthy();
  });
});
