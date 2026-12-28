import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NativeRuleReview } from '../NativeRuleReview';
import { nativeSiemService } from '@/services/nativeSiemService';
import { integrationService } from '@/lib/integrationService';

const content = {
  name: 'Okta admin role granted',
  description: 'Someone was granted an admin role in Okta.',
  query: '#Vendor="okta"',
  language: 'CQL',
  severity: 'Medium',
  enabled: true,
  config: { search: { outcome: 'detection', lookback: '1h0m' } },
};

function previewFixture(overrides: Record<string, unknown> = {}) {
  return {
    binding: {
      id: 'b1', detection_id: 'd1', integration_id: 'int-1', vendor_rule_id: 'rule-42',
      availability: 'present', binding_status: 'active', last_seen_at: '2026-09-15T10:00:00Z',
    },
    baseline: content,
    local: content,
    remote: content,
    drift: 'local_changed',
    remoteHash: 'hash-1',
    localVersion: 2,
    writesEnabled: true,
    capabilities: { update: null, enable: null, disable: null, delete: null },
    ...overrides,
  };
}

describe('NativeRuleReview production actions', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(nativeSiemService, 'revisions').mockResolvedValue([] as never);
  });

  // An imported rule has no deployment history to act on, so with these gone there was no route
  // to disabling or deleting it anywhere in the app.
  it('offers Disable for a rule that is enabled in production, and sends it', async () => {
    vi.spyOn(nativeSiemService, 'preview').mockResolvedValue(previewFixture() as never);
    const toggle = vi.spyOn(integrationService, 'toggleVendorRule').mockResolvedValue(undefined as never);
    render(<NativeRuleReview bindingId="b1" />);

    fireEvent.click(await screen.findByRole('button', { name: 'Disable rule in the connected SIEM' }));
    expect(screen.getByRole('alertdialog').textContent).toContain('rule-42');
    fireEvent.click(screen.getByRole('button', { name: /^Confirm$/ }));

    await waitFor(() => expect(toggle).toHaveBeenCalledWith('int-1', 'rule-42', false));
  });

  it('offers Enable instead when production has the rule switched off', async () => {
    vi.spyOn(nativeSiemService, 'preview')
      .mockResolvedValue(previewFixture({ remote: { ...content, enabled: false } }) as never);
    render(<NativeRuleReview bindingId="b1" />);

    expect(await screen.findByRole('button', { name: 'Enable rule in the connected SIEM' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Disable rule in the connected SIEM' })).toBeNull();
  });

  // Deleting the rule in CrowdStrike is a different act from deleting the library copy, and the
  // confirmation has to say which one is about to happen.
  it('names the remote rule and separates it from deleting the library copy', async () => {
    vi.spyOn(nativeSiemService, 'preview').mockResolvedValue(previewFixture() as never);
    const remove = vi.spyOn(integrationService, 'deleteVendorRule').mockResolvedValue(undefined as never);
    render(<NativeRuleReview bindingId="b1" />);

    fireEvent.click(await screen.findByRole('button', { name: 'Delete rule from the connected SIEM' }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.textContent).toContain('rule-42');
    expect(dialog.textContent).toContain('not Delete from library');
    expect(screen.queryByRole('button', { name: /^Confirm$/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Delete rule' }));

    await waitFor(() => expect(remove).toHaveBeenCalledWith('int-1', 'rule-42'));
  });

  it('shows one card when both sides match, and marks changed lines when they do not', async () => {
    const preview = vi.spyOn(nativeSiemService, 'preview').mockResolvedValue(previewFixture({ drift: 'in_sync' }) as never);
    const { unmount } = render(<NativeRuleReview bindingId="b1" providerName="Elastic Lab" />);
    expect(await screen.findByText('In your library and in Elastic Lab')).toBeTruthy();
    expect(screen.getAllByText('#Vendor="okta"')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /previous matching version/ })).toBeNull();
    unmount();

    preview.mockResolvedValue(previewFixture({ local: { ...content, query: '#Vendor="okta"\n| new=1' } }) as never);
    render(<NativeRuleReview bindingId="b1" providerName="Elastic Lab" />);
    expect((await screen.findByText('| new=1')).parentElement?.className).toContain('bg-emerald-500/15');
  });

  // `enabled` lives beside `config`, not inside it, so a dump of `config` alone showed every
  // setting except whether the rule runs -- the field this comparison turns on.
  it('answers whether each side is running, as a field and in the raw content', async () => {
    vi.spyOn(nativeSiemService, 'preview').mockResolvedValue(previewFixture({
      local: { ...content, enabled: false },
    }) as never);
    const { container } = render(<NativeRuleReview bindingId="b1" />);

    expect(await screen.findByText('Inactive')).toBeTruthy();
    expect(screen.getByText('Active')).toBeTruthy();
    expect(container.textContent).toContain('"enabled": false');
  });

  // The server refuses with this sentence; offering the button anyway would only find that out
  // after the user pressed it.
  it('disables a gated action and states the reason the server gave', async () => {
    vi.spyOn(nativeSiemService, 'preview').mockResolvedValue(previewFixture({
      capabilities: {
        update: null, enable: null,
        disable: 'CrowdStrike changed since you last checked. Review the difference before enabling or disabling.',
        delete: null,
      },
    }) as never);
    render(<NativeRuleReview bindingId="b1" />);

    const disable = await screen.findByRole('button', { name: 'Disable rule in the connected SIEM' });
    expect((disable as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Review the difference before enabling or disabling/)).toBeTruthy();
  });
});
