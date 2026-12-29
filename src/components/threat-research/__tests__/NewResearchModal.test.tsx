import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NewResearchModal } from '../NewResearchModal';

const mocks = vi.hoisted(() => ({
  list: vi.fn(), start: vi.fn(), toast: vi.fn(), profile: vi.fn(), platforms: [] as string[],
}));
vi.mock('@/lib/supabaseClient', () => ({
  supabase: { from: () => ({ select: () => ({ eq: (_column: string, id: string) => ({
    single: () => mocks.profile(id),
  }) }) }) },
}));
vi.mock('@/context/PermissionsContext', () => ({ usePermissions: () => ({ userId: 'user-1' }) }));
vi.mock('@/lib/integrationService', () => ({ integrationService: { listIntegrations: mocks.list } }));
vi.mock('@/lib/threatResearchService', () => ({ startThreatResearch: mocks.start }));
vi.mock('@/hooks/useToast', () => ({ useToast: () => ({ showToast: mocks.toast }) }));
vi.mock('@/hooks/useEnvironmentProfile', () => ({
  useEnvironmentProfile: () => ({ profile: { siem_platforms: mocks.platforms }, isLoading: false }),
}));

const connection = (id: string, provider: string, over = {}) => ({
  id, provider, name: `${id} name`, status: 'connected', is_default: false, updated_at: '2026-12-01T00:00:00Z', ...over,
});
const profile = (role: string, permission_overrides: unknown = null) =>
  mocks.profile.mockResolvedValue({ data: { role, permission_overrides }, error: null });
const open = () => render(<MemoryRouter><NewResearchModal open onClose={vi.fn()} /></MemoryRouter>);
const choose = async (label: string, option: RegExp | string) => {
  fireEvent.click(screen.getByLabelText(label, { exact: false }));
  fireEvent.click(await screen.findByRole('option', { name: option }));
};
const start = async () => {
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'LSASS memory dumping' } });
  fireEvent.click(screen.getByRole('button', { name: 'Launch agents' }));
  await waitFor(() => expect(mocks.start).toHaveBeenCalled());
  return mocks.start.mock.calls[0];
};

describe('where research queries are tested', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.platforms = ['Microsoft Defender XDR'];
    mocks.start.mockResolvedValue({ session_id: 'session-1' });
    profile('owner');
  });

  it.each([
    ['Microsoft Defender XDR', 'defender_xdr'],
    ['Microsoft Sentinel', 'sentinel'],
    ['CrowdStrike Falcon', 'crowdstrike'],
    ['Elastic Security', 'elastic'],
  ])('names the only %s connection', async (platform, provider) => {
    mocks.platforms = [platform];
    mocks.list.mockResolvedValue([connection('mine', provider), connection('other', 'splunk')]);
    open();
    expect(await screen.findByText('Each new query is tested in mine name.')).toBeTruthy();
    expect(screen.queryByText('Test queries in')).toBeNull();
    expect(await start()).toEqual(['LSASS memory dumping', platform, 'mine']);
  });

  it('preselects the default of two connections', async () => {
    mocks.list.mockResolvedValue([
      connection('newer', 'defender_xdr', { updated_at: '2026-12-20T00:00:00Z' }),
      connection('default', 'defender_xdr', { is_default: true }),
    ]);
    open();
    expect((await screen.findByLabelText('Test queries in')).textContent).toBe('default name');
    expect((await start())[2]).toBe('default');
  });

  it('preselects the connection updated last when none is the default', async () => {
    mocks.list.mockResolvedValue([
      connection('older', 'defender_xdr'),
      connection('newer', 'defender_xdr', { updated_at: '2026-12-20T00:00:00Z' }),
    ]);
    open();
    expect((await screen.findByLabelText('Test queries in')).textContent).toBe('newer name');
    expect((await start())[2]).toBe('newer');
  });

  it('sends the connection the user chose', async () => {
    mocks.list.mockResolvedValue([
      connection('default', 'defender_xdr', { is_default: true }), connection('second', 'defender_xdr'),
    ]);
    open();
    await screen.findByLabelText('Test queries in');
    await choose('Test queries in', 'second name');
    expect((await start())[2]).toBe('second');
  });

  it('forgets the chosen connection when the platform changes', async () => {
    mocks.list.mockResolvedValue([
      connection('default', 'defender_xdr', { is_default: true }), connection('second', 'defender_xdr'),
      connection('sentinel', 'sentinel'),
    ]);
    open();
    await screen.findByLabelText('Test queries in');
    await choose('Test queries in', 'second name');
    await choose('Write detections for', /Microsoft Sentinel/);
    expect(screen.getByText('Each new query is tested in sentinel name.')).toBeTruthy();
    await choose('Write detections for', /Microsoft Defender XDR/);
    expect(screen.getByLabelText('Test queries in').textContent).toBe('default name');
  });

  it('says when no connection is connected', async () => {
    mocks.list.mockResolvedValue([
      connection('broken', 'defender_xdr', { status: 'error' }), connection('sentinel', 'sentinel'),
    ]);
    open();
    expect(await screen.findByText("No connected Microsoft Defender XDR, so queries won't be tested.")).toBeTruthy();
    expect((await start())[2]).toBeUndefined();
  });

  it.each(['Splunk', 'Google Chronicle'])('says that %s queries cannot be tested', async (platform) => {
    mocks.platforms = [platform];
    mocks.list.mockResolvedValue([connection('mine', 'splunk'), connection('mine-2', 'chronicle')]);
    open();
    expect(await screen.findByText(`Queries for ${platform} can't be tested yet.`)).toBeTruthy();
    expect((await start())[2]).toBeUndefined();
  });

  it('says nothing about tests until a platform is chosen', async () => {
    mocks.platforms = [];
    mocks.list.mockResolvedValue([connection('mine', 'defender_xdr')]);
    open();
    await act(async () => { await mocks.list.mock.results[0].value; });
    expect(screen.queryByText(/tested/)).toBeNull();
  });

  const refusal = "You don't have permission to run SIEM queries, so queries won't be tested.";

  it.each([
    ['one connection', [connection('mine', 'defender_xdr')]],
    ['two connections', [connection('mine', 'defender_xdr'), connection('second', 'defender_xdr')]],
    ['no connection', []],
  ])('promises no test to a user who may not run SIEM queries: %s', async (_name, connections) => {
    profile('analyst');
    mocks.list.mockResolvedValue(connections);
    open();
    expect(await screen.findByText(refusal)).toBeTruthy();
    expect(mocks.profile).toHaveBeenCalledWith('user-1');
    expect(screen.queryByText(/Each new query is tested|No connected/)).toBeNull();
    expect(screen.queryByLabelText('Test queries in')).toBeNull();
    expect((await start())[2]).toBeUndefined();
  });

  it('follows the permission changes of one user', async () => {
    mocks.list.mockResolvedValue([connection('mine', 'defender_xdr')]);
    profile('owner', { revoked: ['integrations:sync'] });
    const { unmount } = open();
    expect(await screen.findByText(refusal)).toBeTruthy();
    unmount();

    profile('analyst', { granted: ['integrations:sync'] });
    open();
    expect(await screen.findByText('Each new query is tested in mine name.')).toBeTruthy();
  });

  it('keeps the text for an untestable platform without the permission', async () => {
    profile('analyst');
    mocks.platforms = ['Splunk'];
    mocks.list.mockResolvedValue([]);
    open();
    await act(async () => { await mocks.profile.mock.results[0]?.value; });
    expect(screen.getByText("Queries for Splunk can't be tested yet.")).toBeTruthy();
    expect(screen.queryByText(refusal)).toBeNull();
  });

  it.each([
    ['is loading', () => mocks.profile.mockReturnValue(new Promise(() => {}))],
    ['cannot be loaded', () => mocks.profile.mockResolvedValue({ data: null, error: { message: 'offline' } })],
  ])('says nothing about tests while the role %s', async (_name, breakIt) => {
    breakIt();
    mocks.list.mockResolvedValue([connection('mine', 'defender_xdr'), connection('second', 'defender_xdr')]);
    open();
    await act(async () => { await mocks.list.mock.results[0].value; });
    expect(screen.queryByText(/tested/)).toBeNull();
    expect(screen.queryByLabelText('Test queries in')).toBeNull();
    expect((await start())[2]).toBeUndefined();
  });

  it('announces the text about tests and ties it to the platform list', async () => {
    mocks.list.mockResolvedValue([connection('mine', 'defender_xdr')]);
    open();
    // Present before the text arrives, or a screen reader does not announce it.
    const note = screen.getByRole('status');
    expect(note.textContent).toBe('');
    await waitFor(() => expect(note.textContent).toBe('Each new query is tested in mine name.'));
    const describedBy = screen.getByLabelText('Write detections for').getAttribute('aria-describedby')?.split(' ');
    expect(describedBy).toEqual(['tr-siem-help', note.id]);
  });

  it('starts research without a word about tests when the connections cannot be loaded', async () => {
    mocks.list.mockRejectedValue(new Error('offline'));
    open();
    await waitFor(() => expect(mocks.list).toHaveBeenCalled());
    expect(await start()).toEqual(['LSASS memory dumping', 'Microsoft Defender XDR', undefined]);
    expect(screen.queryByText(/tested/)).toBeNull();
    expect(mocks.toast).not.toHaveBeenCalled();
  });
});

describe('the agents', () => {
  it('lists the four that run', () => {
    vi.clearAllMocks();
    mocks.platforms = [];
    mocks.list.mockResolvedValue([]);
    profile('owner');
    open();
    const grid = screen.getByText('Detection Engineer').closest('.grid')!;
    expect(grid.className).toContain('grid-cols-4');
    expect(grid.children).toHaveLength(4);
    expect(screen.queryByText('QA')).toBeNull();
    expect(screen.getByText('Four agents collaborate · usually 5–15 min')).toBeTruthy();
  });
});
