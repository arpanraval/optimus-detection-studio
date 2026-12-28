import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NativeRulesPanel } from '../NativeRulesPanel';
import { NativeRuleReview } from '../NativeRuleReview';
import { SiemLibraryBadge } from '../SiemLibraryBadge';
import { nativeSiemService } from '@/services/nativeSiemService';
import type { Detection, Integration } from '@/types';
import type { InventoryRow } from '../../../../supabase/functions/_shared/native-siem-model';

const integrationFixture = { id: 'connection', name: 'Falcon', provider: 'crowdstrike' } as Integration;

function rowsFixture(count: number): InventoryRow[] {
  return Array.from({ length: count }, (_, i) => ({
    id: String(i),
    integration_id: 'connection',
    vendor_rule_id: `vendor-${i}`,
    rule_family: 'correlation',
    display_name: `Suspicious process ${i}`,
    observed_enabled: true,
    availability: 'present',
    normalization_error: null,
    match_candidate_count: 0,
    relationship: 'not_in_library',
    latest_snapshot_id: `snap-${i}`,
    remote_changed: false,
    binding_id: null,
    binding_status: null,
    detection_id: null,
    last_seen_at: '2026-09-15T00:00:00Z',
  }));
}

const ZERO_COUNTS = {
  not_in_library: 0,
  already_in_library: 0,
  archived_in_library: 0,
  match_needed: 0,
  unsupported: 0,
  importable: 0,
  changed: 0,
  missing: 0,
};

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(nativeSiemService, 'latestRun').mockResolvedValue(null);
  vi.spyOn(nativeSiemService, 'inventoryCounts').mockResolvedValue(ZERO_COUNTS);
  vi.spyOn(nativeSiemService, 'inventoryPage').mockResolvedValue({ rows: [], hasMore: false });
});

describe('NativeRulesPanel', () => {
  it('opens finished import results once, then keeps them behind a button', async () => {
    localStorage.clear();
    vi.spyOn(nativeSiemService, 'latestRun').mockImplementation(async (_id, kinds) =>
      kinds?.includes('import_selection')
        ? { id: 'imp-1', status: 'complete', phase: 'complete', kind: 'import_selection', created_at: '',
          completed_at: '2026-09-15T00:00:00Z', heartbeat_at: null, error_message: null }
        : null);
    vi.spyOn(nativeSiemService, 'importResults').mockResolvedValue([
      { vendor_rule_id: 'v1', status: 'imported', error_message: null, detection_id: 'd1', binding_id: 'b1' }]);
    vi.spyOn(nativeSiemService, 'catalogDisplayNames').mockResolvedValue({ v1: 'Rule one' });
    const draw = () => render(<MemoryRouter><NativeRulesPanel integration={integrationFixture} /></MemoryRouter>);

    const first = draw();
    expect(await screen.findByText(/Imported 1 rules/)).toBeTruthy();
    first.unmount();

    draw();
    fireEvent.click(await screen.findByRole('button', { name: 'Show last import results' }));
    expect(await screen.findByText(/Imported 1 rules/)).toBeTruthy();
    localStorage.clear();
  });

  it('counts rules that are gone from the SIEM separately', async () => {
    vi.spyOn(nativeSiemService, 'latestRun').mockImplementation(async (_id, kinds) =>
      kinds?.includes('import_selection') ? null : { id: 'r', status: 'complete', phase: 'complete', kind: 'inventory',
        discovery_complete: true, created_at: '', completed_at: '2026-09-15T00:00:00Z', heartbeat_at: null, error_message: null });
    vi.spyOn(nativeSiemService, 'inventoryCounts').mockResolvedValue({ ...ZERO_COUNTS, already_in_library: 10, missing: 1 });
    render(<MemoryRouter><NativeRulesPanel integration={integrationFixture} /></MemoryRouter>);
    expect(await screen.findByText(/^9 rules found · 1 no longer in/)).toBeTruthy();
  });

  // An empty list after a check that did not finish is a statement about the CHECK, not about
  // production. Reporting "no rules in this account" there turns a failure to look into a claim.
  it('does not call the account empty when the last check failed', async () => {
    // latestRun is asked for inventory kinds and, separately, for an in-flight import run.
    // Answering both with the same row makes the panel adopt the failed scan as an import too.
    vi.spyOn(nativeSiemService, 'latestRun').mockImplementation(async (_id, kinds) =>
      kinds?.includes('import_selection') ? null : ({
      id: 'run-failed', status: 'failed', phase: 'hydration', kind: 'inventory',
      created_at: '2026-09-15T00:00:00Z', completed_at: '2026-09-15T00:01:00Z',
      heartbeat_at: null, discovery_complete: false,
      error_message: 'CrowdStrike request failed (429)',
    } as never));
    render(
      <MemoryRouter>
        <NativeRulesPanel integration={integrationFixture} />
      </MemoryRouter>,
    );
    expect(await screen.findByText('Could not finish checking CrowdStrike Falcon')).toBeTruthy();
    // Shown once, by the run-status banner -- not repeated in the empty state.
    expect(screen.getAllByText('CrowdStrike request failed (429)')).toHaveLength(1);
    expect(screen.queryByText('No rules in this CrowdStrike Falcon account')).toBeNull();
  });

  it('does not call the account empty when discovery never completed', async () => {
    // latestRun is asked for inventory kinds and, separately, for an in-flight import run.
    // Answering both with the same row makes the panel adopt the failed scan as an import too.
    vi.spyOn(nativeSiemService, 'latestRun').mockImplementation(async (_id, kinds) =>
      kinds?.includes('import_selection') ? null : ({
      id: 'run-partial', status: 'partial', phase: 'hydration', kind: 'inventory',
      created_at: '2026-09-15T00:00:00Z', completed_at: '2026-09-15T00:01:00Z',
      heartbeat_at: null, discovery_complete: false, error_message: null,
    } as never));
    render(
      <MemoryRouter>
        <NativeRulesPanel integration={integrationFixture} />
      </MemoryRouter>,
    );
    expect(await screen.findByText('The last check did not finish')).toBeTruthy();
    expect(screen.queryByText('No rules in this CrowdStrike Falcon account')).toBeNull();
  });

  it('calls the account empty only after a completed, fully discovered check', async () => {
    // latestRun is asked for inventory kinds and, separately, for an in-flight import run.
    // Answering both with the same row makes the panel adopt the failed scan as an import too.
    vi.spyOn(nativeSiemService, 'latestRun').mockImplementation(async (_id, kinds) =>
      kinds?.includes('import_selection') ? null : ({
      id: 'run-complete', status: 'complete', phase: 'hydration', kind: 'inventory',
      created_at: '2026-09-15T00:00:00Z', completed_at: '2026-09-15T00:01:00Z',
      heartbeat_at: null, discovery_complete: true, error_message: null,
    } as never));
    render(
      <MemoryRouter>
        <NativeRulesPanel integration={integrationFixture} />
      </MemoryRouter>,
    );
    expect(await screen.findByText('No rules in this CrowdStrike Falcon account')).toBeTruthy();
  });

  it('shows the fetch action and the never-fetched empty state', async () => {
    render(
      <MemoryRouter>
        <NativeRulesPanel integration={integrationFixture} />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('button', { name: 'Fetch rules from CrowdStrike Falcon' })).toBeTruthy();
    expect(await screen.findByText('No inventory yet')).toBeTruthy();
  });

  it('prefers the search empty state over the never-fetched state', async () => {
    // Regression: an existing connection whose catalog came from the Task 1 backfill has no
    // 'inventory'/'refresh_tracked' run (hasEverFetched is false) even though rows exist. A
    // non-matching search on it must explain the search, not claim there is no inventory.
    render(
      <MemoryRouter>
        <NativeRulesPanel integration={integrationFixture} />
      </MemoryRouter>,
    );
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search production rules' }), {
      target: { value: 'nonexistent-rule' },
    });
    expect(await screen.findByText('No matching rules')).toBeTruthy();
    expect(screen.queryByText('No inventory yet')).toBeNull();
  });

  it('prefers the filter empty state over the never-fetched state', async () => {
    vi.spyOn(nativeSiemService, 'inventoryCounts').mockResolvedValue({
      ...ZERO_COUNTS,
      already_in_library: 5,
    });
    render(
      <MemoryRouter>
        <NativeRulesPanel integration={integrationFixture} />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Match needed 0' }));
    expect(await screen.findByText('Nothing in this view')).toBeTruthy();
    expect(screen.queryByText('No inventory yet')).toBeNull();
  });

  it('still shows the never-fetched state with no search and no filter active', async () => {
    render(
      <MemoryRouter>
        <NativeRulesPanel integration={integrationFixture} />
      </MemoryRouter>,
    );
    expect(await screen.findByText('No inventory yet')).toBeTruthy();
  });

  it('shows the empty-account state once a run has completed and found nothing', async () => {
    vi.spyOn(nativeSiemService, 'latestRun').mockResolvedValue({
      id: 'run-1',
      status: 'complete',
      phase: 'complete',
      kind: 'inventory',
      discovery_complete: true,
      created_at: '2026-09-15T00:00:00Z',
      completed_at: '2026-09-15T00:05:00Z',
      heartbeat_at: null,
      error_message: null,
    });
    render(
      <MemoryRouter>
        <NativeRulesPanel integration={integrationFixture} />
      </MemoryRouter>,
    );
    expect(await screen.findByText('No rules in this CrowdStrike Falcon account')).toBeTruthy();
    expect(screen.queryByText('No inventory yet')).toBeNull();
  });

  it('renders the classification chips with counts', async () => {
    vi.spyOn(nativeSiemService, 'inventoryCounts').mockResolvedValue({
      not_in_library: 3,
      importable: 3,
      already_in_library: 1,
      archived_in_library: 2,
      match_needed: 1,
      unsupported: 1,
      changed: 1,
      missing: 0,
    });
    render(
      <MemoryRouter>
        <NativeRulesPanel integration={integrationFixture} />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('button', { name: 'All rules 8' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Not in library 3' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Already in library 1' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Match needed 1' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Archived in library 2' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Unsupported 1' })).toBeTruthy();
    // A changed rule is already counted under Already in library, so All rules stays 8.
    const names = screen.getAllByRole('button').map((button) => button.getAttribute('aria-label'));
    expect(names.indexOf('Changed 1')).toBe(names.indexOf('Already in library 1') + 1);
  });

  it('asks the server for changed rules when the Changed chip is chosen', async () => {
    vi.spyOn(nativeSiemService, 'inventoryCounts').mockResolvedValue({ ...ZERO_COUNTS, changed: 2 });
    const inventoryPage = vi.spyOn(nativeSiemService, 'inventoryPage');
    render(
      <MemoryRouter>
        <NativeRulesPanel integration={integrationFixture} />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Changed 2' }));
    await waitFor(() =>
      expect(inventoryPage).toHaveBeenLastCalledWith(expect.objectContaining({ relationship: 'changed' })),
    );
  });

  it('creates no detection and issues no write calls by rendering', async () => {
    const startInventory = vi.spyOn(nativeSiemService, 'startInventory');
    render(
      <MemoryRouter>
        <NativeRulesPanel integration={integrationFixture} />
      </MemoryRouter>,
    );
    await screen.findByText('No inventory yet');
    expect(startInventory).not.toHaveBeenCalled();
  });

  it('renders one page at a time regardless of inventory size', async () => {
    const inventoryPage = vi
      .spyOn(nativeSiemService, 'inventoryPage')
      .mockResolvedValue({ rows: rowsFixture(50), hasMore: true });
    vi.spyOn(nativeSiemService, 'inventoryCounts').mockResolvedValue({
      not_in_library: 2000,
      importable: 2000,
      already_in_library: 0,
      archived_in_library: 0,
      match_needed: 0,
      unsupported: 0,
      changed: 0,
  missing: 0,
    });

    render(
      <MemoryRouter>
        <NativeRulesPanel integration={integrationFixture} />
      </MemoryRouter>,
    );

    await screen.findByText('Suspicious process 0');
    expect(screen.getAllByRole('row')).toHaveLength(51); // 50 rows + header
    expect(inventoryPage).toHaveBeenCalledWith(expect.objectContaining({ page: 0 }));
    // 2,000 rules in the account, one page in the browser.
    expect(inventoryPage).toHaveBeenCalledTimes(1);
  });

  it('asks the server for the next page instead of slicing a full download', async () => {
    const inventoryPage = vi
      .spyOn(nativeSiemService, 'inventoryPage')
      .mockResolvedValue({ rows: rowsFixture(50), hasMore: true });
    render(
      <MemoryRouter>
        <NativeRulesPanel integration={integrationFixture} />
      </MemoryRouter>,
    );
    await screen.findByText('Suspicious process 0');

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));

    expect(inventoryPage).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1 }));
  });
});

describe('NativeRulesPanel import submission', () => {
  it('submits explicit ids from a partial, incomplete inventory run', async () => {
    const partialRun = {
      id: 'run-partial',
      status: 'partial',
      phase: 'hydration',
      kind: 'inventory',
      discovery_complete: false,
      created_at: '2026-09-15T00:00:00Z',
      completed_at: null,
      heartbeat_at: null,
      error_message: null,
    };
    vi.spyOn(nativeSiemService, 'latestRun').mockImplementation(async (_integrationId, kinds) => {
      if (kinds.includes('import_selection')) return null;
      return partialRun;
    });
    vi.spyOn(nativeSiemService, 'inventoryPage').mockResolvedValue({ rows: rowsFixture(1), hasMore: false });
    vi.spyOn(nativeSiemService, 'inventoryCounts').mockResolvedValue({ ...ZERO_COUNTS, not_in_library: 1 });
    vi.spyOn(nativeSiemService, 'importResults').mockResolvedValue([]);
    const startImport = vi.spyOn(nativeSiemService, 'startImport').mockResolvedValue({
      id: 'import-1',
      status: 'queued',
      phase: 'hydration',
      kind: 'import_selection',
      created_at: '2026-09-15T00:00:00Z',
      completed_at: null,
      heartbeat_at: null,
      error_message: null,
    });

    render(
      <MemoryRouter>
        <NativeRulesPanel integration={integrationFixture} />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Suspicious process 0' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Import selected (1)' }));

    await vi.waitFor(() => expect(startImport).toHaveBeenCalled());
    expect(startImport).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceRunId: 'run-partial',
        ids: ['vendor-0'],
      }),
    );
    expect(startImport.mock.calls[0][0].allMatching).toBeFalsy();
  });

  it('shows the fetch-first message and issues no import call when there is no inventory run at all', async () => {
    // Current production state for the one live connection: its catalog came from the Task 1
    // backfill, so latestRun(['inventory']) resolves null even though rows already exist.
    vi.spyOn(nativeSiemService, 'latestRun').mockResolvedValue(null);
    vi.spyOn(nativeSiemService, 'inventoryPage').mockResolvedValue({ rows: rowsFixture(1), hasMore: false });
    vi.spyOn(nativeSiemService, 'inventoryCounts').mockResolvedValue({ ...ZERO_COUNTS, not_in_library: 1 });
    const startImport = vi.spyOn(nativeSiemService, 'startImport');

    render(
      <MemoryRouter>
        <NativeRulesPanel integration={integrationFixture} />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Suspicious process 0' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Import selected (1)' }));

    expect(await screen.findByText('Fetch rules from CrowdStrike Falcon before importing')).toBeTruthy();
    expect(startImport).not.toHaveBeenCalled();
  });

  it('submits a completed inventory run id unchanged', async () => {
    const completeRun = {
      id: 'run-complete',
      status: 'complete',
      phase: 'complete',
      kind: 'inventory',
      discovery_complete: true,
      created_at: '2026-09-15T00:00:00Z',
      completed_at: '2026-09-15T00:05:00Z',
      heartbeat_at: null,
      error_message: null,
    };
    vi.spyOn(nativeSiemService, 'latestRun').mockImplementation(async (_integrationId, kinds) => {
      if (kinds.includes('import_selection')) return null;
      return completeRun;
    });
    vi.spyOn(nativeSiemService, 'inventoryPage').mockResolvedValue({ rows: rowsFixture(1), hasMore: false });
    vi.spyOn(nativeSiemService, 'inventoryCounts').mockResolvedValue({ ...ZERO_COUNTS, not_in_library: 1 });
    vi.spyOn(nativeSiemService, 'importResults').mockResolvedValue([]);
    const startImport = vi.spyOn(nativeSiemService, 'startImport').mockResolvedValue({
      id: 'import-2',
      status: 'queued',
      phase: 'hydration',
      kind: 'import_selection',
      created_at: '2026-09-15T00:00:00Z',
      completed_at: null,
      heartbeat_at: null,
      error_message: null,
    });

    render(
      <MemoryRouter>
        <NativeRulesPanel integration={integrationFixture} />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Suspicious process 0' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Import selected (1)' }));

    await vi.waitFor(() => expect(startImport).toHaveBeenCalled());
    expect(startImport).toHaveBeenCalledWith(expect.objectContaining({ sourceRunId: 'run-complete' }));
  });
});

describe('SiemLibraryBadge', () => {
  it('does not infer deployment from library status or hidden connection data', () => {
    render(
      <SiemLibraryBadge
        detection={
          {
            status: 'Production',
            native_provenance: {
              kind: 'native_siem',
              provider: 'crowdstrike',
              connection_name: 'Falcon',
              imported_at: '',
            },
          } as Detection
        }
      />,
    );
    expect(screen.getByText('CrowdStrike Falcon · State unavailable')).toBeTruthy();
  });

  // siem_link_existing deliberately preserves a GitHub or legacy rule's own provenance when it is
  // linked to a CrowdStrike rule, so gating the badge on native_provenance hid the SIEM identity
  // of exactly the rules match resolution exists to connect.
  it('shows the SIEM identity of a linked rule that kept its original provenance', () => {
    render(
      <SiemLibraryBadge
        detection={
          {
            status: 'Production',
            source: 'github',
            siem_observations: [
              {
                binding_status: 'active',
                availability: 'present',
                observed_enabled: true,
                last_seen_at: '2026-09-15T00:00:00Z',
                provider: 'crowdstrike',
              },
            ],
          } as unknown as Detection
        }
      />,
    );
    expect(screen.getByText('CrowdStrike Falcon · Enabled')).toBeTruthy();
  });

  it('shows nothing for a rule with neither provenance nor a binding', () => {
    const { container } = render(
      <SiemLibraryBadge detection={{ status: 'Production', source: 'github' } as unknown as Detection} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('shows a Draft library rule as enabled when the SIEM observation says so', () => {
    render(
      <SiemLibraryBadge
        detection={
          {
            status: 'Draft',
            native_provenance: {
              kind: 'native_siem',
              provider: 'crowdstrike',
              connection_name: 'Falcon',
              imported_at: '',
            },
            siem_observations: [
              {
                binding_status: 'active',
                availability: 'present',
                observed_enabled: true,
                last_seen_at: '2026-09-14T10:00:00Z',
              },
            ],
          } as Detection
        }
      />,
    );
    expect(screen.getByText('CrowdStrike Falcon · Enabled')).toBeTruthy();
  });

  it('compresses multiple bindings into a "SIEM ×N" badge with an accessible popover, never a flattened Enabled claim', async () => {
    render(
      <SiemLibraryBadge
        detection={
          {
            status: 'Production',
            siem_observations: [
              { id: 'b1', binding_status: 'active', availability: 'present', observed_enabled: true,
                last_seen_at: '2026-09-15T00:00:00Z', provider: 'crowdstrike' },
              { id: 'b2', binding_status: 'active', availability: 'present', observed_enabled: false,
                last_seen_at: '2026-09-14T00:00:00Z', provider: 'splunk' },
            ],
          } as unknown as Detection
        }
      />,
    );
    const toggle = screen.getByRole('button', { name: 'SIEM ×2' });
    expect(screen.queryByText(/^CrowdStrike Falcon · Enabled$/)).toBeNull();
    fireEvent.click(toggle);
    expect(await screen.findByText('CrowdStrike Falcon · Enabled')).toBeTruthy();
    expect(screen.getByText('Splunk · Disabled')).toBeTruthy();
  });
});

describe('NativeRulesPanel — span-pages selection under a narrowing filter (C1)', () => {
  const completeRun = {
    id: 'run-1',
    status: 'complete' as const,
    phase: 'complete' as const,
    kind: 'inventory' as const,
    discovery_complete: true,
    created_at: '2026-09-15T00:00:00Z',
    completed_at: '2026-09-15T00:05:00Z',
    heartbeat_at: null,
    error_message: null,
  };

  beforeEach(() => {
    vi.spyOn(nativeSiemService, 'latestRun').mockResolvedValue(completeRun);
    vi.spyOn(nativeSiemService, 'inventoryCounts').mockResolvedValue({
      ...ZERO_COUNTS,
      not_in_library: 800,
      importable: 800,
    });
    vi.spyOn(nativeSiemService, 'inventoryPage').mockResolvedValue({ rows: rowsFixture(3), hasMore: true });
  });

  it('offers "select all matching" with no search and no relationship filter active', async () => {
    render(
      <MemoryRouter>
        <NativeRulesPanel integration={integrationFixture} />
      </MemoryRouter>,
    );
    // The span-pages link only renders once something on the page is selected.
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Suspicious process 0' }));
    expect(await screen.findByRole('button', { name: /Select all 800 matching rules/ })).toBeTruthy();
  });

  it('keeps a rule that is ticked the moment the list appears', async () => {
    const box = () => screen.queryByRole('checkbox', { name: 'Select Suspicious process 0' });
    // Clicks right after the list is drawn, before React runs the effects that follow a drawing.
    const observer = new MutationObserver(() => {
      if (!box()) return;
      observer.disconnect();
      box()!.click();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    render(
      <MemoryRouter>
        <NativeRulesPanel integration={integrationFixture} />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('button', { name: /Select all 800 matching rules/ })).toBeTruthy();
  });

  // C1 was originally closed by suppressing the affordance under any filter, because
  // siem_start_import had no way to express "all rules matching THIS filter" and would have
  // imported the whole catalog. The server now takes the predicate, so the affordance is back --
  // and the filter has to travel with the request or the same bug returns.
  it('sends the active search with an all-matching selection', async () => {
    const startImport = vi.spyOn(nativeSiemService, 'startImport')
      .mockResolvedValue({ ...completeRun, id: 'import-1' } as never);
    vi.spyOn(nativeSiemService, 'importResults').mockResolvedValue([]);
    render(
      <MemoryRouter>
        <NativeRulesPanel integration={integrationFixture} />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Suspicious process 0' }));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search production rules' }), {
      target: { value: 'proc' },
    });
    // Wait for the debounce to reach the server: the frozen predicate must match the filter the
    // displayed page was fetched under, not a value the user has not seen results for yet.
    await waitFor(() => expect(nativeSiemService.inventoryPage)
      .toHaveBeenCalledWith(expect.objectContaining({ search: 'proc' })));
    fireEvent.click(await screen.findByRole('button', { name: /Select all 800 matching rules/ }));
    fireEvent.click(await screen.findByRole('button', { name: /^Import/ }));

    await waitFor(() => expect(startImport).toHaveBeenCalled());
    expect(startImport.mock.calls[0][0]).toMatchObject({
      allMatching: true, selectionSearch: 'proc', selectionRelationship: 'all',
    });
  });

  it('sends the active relationship chip with an all-matching selection', async () => {
    const startImport = vi.spyOn(nativeSiemService, 'startImport')
      .mockResolvedValue({ ...completeRun, id: 'import-1' } as never);
    vi.spyOn(nativeSiemService, 'importResults').mockResolvedValue([]);
    render(
      <MemoryRouter>
        <NativeRulesPanel integration={integrationFixture} />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Suspicious process 0' }));
    fireEvent.click(screen.getByRole('button', { name: /Not in library/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Select all 800 matching rules/ }));
    fireEvent.click(await screen.findByRole('button', { name: /^Import/ }));

    await waitFor(() => expect(startImport).toHaveBeenCalled());
    expect(startImport.mock.calls[0][0]).toMatchObject({
      allMatching: true, selectionRelationship: 'not_in_library',
    });
  });

  // A chip that excludes every importable row has nothing to "select all" of, and the old
  // affordance advertised the unfiltered not_in_library count regardless.
  it('does not offer all-matching under a relationship chip that excludes importable rules', async () => {
    render(
      <MemoryRouter>
        <NativeRulesPanel integration={integrationFixture} />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Suspicious process 0' }));
    await screen.findByRole('button', { name: /Select all 800 matching rules/ });
    fireEvent.click(screen.getByRole('button', { name: /Already in library/ }));
    expect(screen.queryByRole('button', { name: /Select all .* matching rules/ })).toBeNull();
  });
});

describe('NativeRulesPanel — "Check for SIEM changes" (I2)', () => {
  it('calls refreshTracked, not startInventory, when clicked', async () => {
    const refreshTracked = vi.spyOn(nativeSiemService, 'refreshTracked').mockResolvedValue({
      id: 'run-2',
      status: 'queued',
      phase: 'queued',
      kind: 'refresh_tracked',
      discovery_complete: false,
      created_at: '2026-09-15T00:00:00Z',
      completed_at: null,
      heartbeat_at: null,
      error_message: null,
    });
    const startInventory = vi.spyOn(nativeSiemService, 'startInventory');
    render(
      <MemoryRouter>
        <NativeRulesPanel integration={integrationFixture} />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Check for SIEM changes' }));
    expect(refreshTracked).toHaveBeenCalledWith('connection');
    expect(startInventory).not.toHaveBeenCalled();
  });
});

describe('NativeRuleReview is review, not a second deploy button', () => {
  it('offers local actions but no vendor write', async () => {
    vi.spyOn(nativeSiemService, 'preview').mockResolvedValue({
      binding: { id: 'b1', detection_id: 'd1', vendor_rule_id: 'v1', availability: 'present' },
      baseline: { query: 'old' }, local: { query: 'new' }, remote: { query: 'old', enabled: true },
      drift: 'local_changed', remoteHash: 'h', localVersion: 1, writesEnabled: true,
      capabilities: { update: null, enable: null, disable: null, delete: null },
    } as never);
    vi.spyOn(nativeSiemService, 'revisions').mockResolvedValue([] as never);
    render(<NativeRuleReview bindingId="b1" />);

    expect(await screen.findByRole('button', { name: 'Edit library copy' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Replace library copy/ })).toBeTruthy();
    // The one write path is the Deploy button; a second one here is the duplication being removed.
    expect(screen.queryByRole('button', { name: /Send changes to CrowdStrike/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /in SIEM/ })).toBeNull();
  });
});
