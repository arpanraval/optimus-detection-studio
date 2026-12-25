import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NativeDetectionBindings } from '../NativeDetectionBindings';
import { nativeSiemService } from '@/services/nativeSiemService';
import { integrationService } from '@/lib/integrationService';

const { fetchBindings } = vi.hoisted(() => ({ fetchBindings: vi.fn() }));
vi.mock('@/lib/supabaseClient', () => ({
  supabase: { from: () => ({ select: () => ({ eq: (_column: string, id: string) => fetchBindings(id) }) }) },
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
  fireEvent.click(screen.getByRole('button', { name: /^Confirm$/ }));
}

describe('NativeDetectionBindings', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    fetchBindings.mockReset();
    vi.spyOn(nativeSiemService, 'preview').mockResolvedValue(preview as never);
    vi.spyOn(nativeSiemService, 'revisions').mockResolvedValue([] as never);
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
      after: { availability: 'missing', last_seen_at: '2026-09-16T12:00:00Z' },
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
    expect(screen.getByText(time(after.last_seen_at))).toBeTruthy();
    expect(screen.getByRole('button', { name: /Production comparison/ }).getAttribute('aria-expanded')).toBe('true');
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
