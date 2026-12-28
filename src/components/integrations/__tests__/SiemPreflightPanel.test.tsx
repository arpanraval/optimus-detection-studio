import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SiemPreflightPanel } from '../SiemPreflightPanel';
import type { Detection, Integration, PreflightResult } from '../../../types';

const mocks = vi.hoisted(() => ({ list: vi.fn(), run: vi.fn(), reset: vi.fn(), result: null as unknown }));
vi.mock('../../../lib/integrationService', () => ({ integrationService: { listIntegrations: mocks.list } }));
vi.mock('../../../hooks/usePreflight', () => ({ usePreflight: () => ({ run: mocks.run, reset: mocks.reset,
  cancel: vi.fn(), loading: false, result: mocks.result, error: null }) }));
vi.mock('../SiemPreflightCharts', () => ({ PreflightTimeChart: () => null, PreflightEntityChart: () => null }));
vi.mock('../SiemFinetuneModal', () => ({ SiemFinetuneModal: () => null }));
vi.mock('../CrowdStrikeFinetuneModal', () => ({ CrowdStrikeFinetuneModal: () => null }));
const detection = { id: 'd1', name: 'Defender rule', queries: [{ id: 'q1', language: 'KQL', query: 'DeviceEvents' }],
  siem_observations: [{ id: 'b1', integration_id: 'defender', selected_query_id: 'q1', binding_status: 'active' }],
} as Detection;

describe('pre-flight integration selection', () => {
  beforeEach(() => vi.clearAllMocks());
  it('keeps a bound Defender connection visible while testing instead of selecting Sentinel', async () => {
    mocks.list.mockResolvedValue([
      { id: 'sentinel', provider: 'sentinel', name: 'Sentinel production', status: 'connected' },
      { id: 'defender', provider: 'defender_xdr', name: 'Defender production', status: 'testing' },
    ]);
    render(<MemoryRouter><SiemPreflightPanel detection={detection} mode="standalone" /></MemoryRouter>);
    expect((await screen.findByRole('alert')).textContent).toContain('Defender production is marked testing');
    expect((screen.getByRole('button', { name: 'Run pre-flight' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/KQL against Defender Advanced Hunting/)).toBeTruthy();
  });
  it('defaults to the bound Defender connection when both Microsoft connections are connected', async () => {
    mocks.list.mockResolvedValue([
      { id: 'sentinel', provider: 'sentinel', name: 'Sentinel production', status: 'connected' },
      { id: 'defender', provider: 'defender_xdr', name: 'Defender production', status: 'connected' },
    ]);
    render(<MemoryRouter><SiemPreflightPanel detection={detection} mode="standalone" /></MemoryRouter>);
    expect(await screen.findByText(/Defender production - Microsoft Defender XDR/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Run pre-flight' }) as HTMLButtonElement).disabled).toBe(false);
  });
  it('offers Elastic for an Elastic query and not for Microsoft KQL', async () => {
    mocks.list.mockResolvedValue([{ id: 'elastic', provider: 'elastic', name: 'Elastic production', status: 'connected' }]);
    const eql = { id: 'd2', name: 'EQL rule', queries: [{ id: 'q1', language: 'EQL', query: 'process where true' }] } as Detection;
    const { unmount } = render(<MemoryRouter><SiemPreflightPanel detection={eql} mode="standalone" /></MemoryRouter>);
    expect(await screen.findByText(/Elastic production - Elastic Security/)).toBeTruthy();
    expect(screen.getByText('process where true')).toBeTruthy();
    unmount();
    render(<MemoryRouter><SiemPreflightPanel detection={detection} mode="standalone" /></MemoryRouter>);
    expect(await screen.findByText('No compatible pre-flight integration')).toBeTruthy();
  });
});

describe('index patterns for a rule that is new to Elastic', () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.result = null; });
  const elastic = { id: 'elastic', provider: 'elastic', name: 'Elastic', status: 'connected' } as Integration;
  const eql = (over = {}) => ({ id: 'd2', name: 'EQL rule',
    queries: [{ id: 'q1', language: 'EQL', query: 'process where true' }], ...over }) as Detection;
  const label = 'Index patterns (comma separated)';
  it('asks for them before the run and tests with them', () => {
    const onIndexChange = vi.fn();
    render(<MemoryRouter><SiemPreflightPanel detection={eql()} integration={elastic} mode="deploy" onIndexChange={onIndexChange} /></MemoryRouter>);
    fireEvent.change(screen.getByLabelText(label), { target: { value: 'logs-a*, logs-b*' } });
    expect(onIndexChange).toHaveBeenLastCalledWith(['logs-a*', 'logs-b*']);
    fireEvent.click(screen.getByRole('button', { name: 'Run pre-flight' }));
    expect(mocks.run).toHaveBeenCalledWith(expect.objectContaining({ index: ['logs-a*', 'logs-b*'] }));
  });
  it('does not ask for a tracked rule or for ES|QL', () => {
    const tracked = eql({ siem_observations: [{ id: 'b', integration_id: 'elastic', selected_query_id: 'q1', binding_status: 'active' }] });
    const esql = eql({ queries: [{ id: 'q1', language: 'ESQL', query: 'FROM logs-*' }] });
    for (const detection of [tracked, esql]) {
      const { unmount } = render(<MemoryRouter><SiemPreflightPanel detection={detection} integration={elastic} mode="deploy" /></MemoryRouter>);
      expect(screen.queryByLabelText(label)).toBeNull();
      unmount();
    }
  });
});

describe('pre-flight result', () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.result = null; });
  const integration = { id: 'defender', provider: 'defender_xdr', name: 'Defender production',
    status: 'connected' } as Integration;
  const rows = (count: number) => Array.from({ length: count }, (_, i) => ({ DeviceName: `host-${i}.example.test` }));
  const makeResult = (over: Partial<PreflightResult> = {}) => ({ id: 'r1', provider: 'defender_xdr', status: 'success',
    validation_passed: true, hit_count: 246, window_days: 30, window_applied: true, sample: rows(25),
    breakdown: { overTime: [], byEntity: [], entityColumn: 'DeviceName' }, ...over }) as PreflightResult;
  const panel = () => (
    <MemoryRouter>
      <SiemPreflightPanel detection={detection} integration={integration} mode="standalone" />
    </MemoryRouter>
  );
  const show = (over: Partial<PreflightResult> = {}) => { mocks.result = makeResult(over); return render(panel()); };
  const bodyRows = () => document.querySelectorAll('tbody tr').length;
  const zeroTitle = 'No matches in the last 30 days';
  const zeroHelp = 'Check that the fields and values in this query exist in your data. '
    + 'A rule that can never match looks the same as a quiet one.';

  const verdict = () => screen.getByTestId('defender-readiness').getAttribute('data-readiness');
  it('says before a run whether the query is ready as a Defender detection', () => {
    render(panel());
    expect(verdict()).toBe('ready');
  });
  it('takes the verdict from what the run returned, and lists each finding once', () => {
    show({ query_text: 'DeviceEvents', schema_warnings: [{ code: 'MISSING_ENTITY', message: 'old wording' }] });
    expect(verdict()).toBe('not_ready');
    expect(screen.getByText(/Return at least one of: DeviceId/)).toBeTruthy();
    expect(screen.queryByText('old wording')).toBeNull();
  });
  it('calls grouped rows results, and hides a chart where every name has one', () => {
    show({ query_text: 'DeviceEvents | summarize count() by DeviceName', hit_count: 2, breakdown: { overTime: [],
      byEntity: [{ name: 'a', hits: 1 }, { name: 'b', hits: 1 }], entityColumn: 'DeviceName' } });
    expect(screen.getByText(/results · last 30 days/)).toBeTruthy();
    expect(screen.queryByText('Top DeviceName')).toBeNull();
  });
  it('gives no verdict for a query that failed to run', () => {
    show({ validation_passed: false });
    expect(screen.queryByTestId('defender-readiness')).toBeNull();
  });
  it('zero matches is not shown as clean', () => {
    show({ hit_count: 0, sample: [] });
    expect(screen.queryByText('Clean to deploy')).toBeNull();
    expect(screen.getAllByText(zeroTitle)).toHaveLength(1);
    expect(screen.queryByText(`${zeroTitle}.`)).toBeNull();
    expect(screen.getByText(zeroHelp)).toBeTruthy();
  });
  it('zero matches keeps the warning when the window was not applied', () => {
    show({ hit_count: 0, sample: [], window_applied: false });
    expect(screen.getByText('No matches found')).toBeTruthy();
    expect(screen.queryByText(zeroTitle)).toBeNull();
    expect(screen.getByText(zeroHelp)).toBeTruthy();
    expect(screen.getByText(/window filter not applied/)).toBeTruthy();
  });
  it('charts come before the matched events', () => {
    show();
    const chart = screen.getByText('Activity over time');
    expect(chart.compareDocumentPosition(screen.getByRole('table')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
  it('shows five rows until asked for more', () => {
    show();
    expect(bodyRows()).toBe(5);
    fireEvent.click(screen.getByRole('button', { name: 'Show all 25 rows' }));
    expect(bodyRows()).toBe(25);
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer rows' }));
    expect(bodyRows()).toBe(5);
  });
  it('has no row toggle for five rows or fewer', () => {
    show({ sample: rows(5) });
    expect(bodyRows()).toBe(5);
    expect(screen.queryByRole('button', { name: /Show (all|fewer)/ })).toBeNull();
  });
  it('a new run collapses the table again', () => {
    const { rerender } = show();
    fireEvent.click(screen.getByRole('button', { name: 'Show all 25 rows' }));
    expect(bodyRows()).toBe(25);
    mocks.result = makeResult({ id: 'r2' });
    rerender(panel());
    expect(bodyRows()).toBe(5);
    expect(screen.getByRole('button', { name: 'Show all 25 rows' })).toBeTruthy();
  });
});
