import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NewResearchModal } from '../NewResearchModal';

const mocks = vi.hoisted(() => ({ list: vi.fn(), start: vi.fn(), toast: vi.fn(), platforms: [] as string[] }));
vi.mock('@/lib/integrationService', () => ({ integrationService: { listIntegrations: mocks.list } }));
vi.mock('@/lib/threatResearchService', () => ({ startThreatResearch: mocks.start }));
vi.mock('@/hooks/useToast', () => ({ useToast: () => ({ showToast: mocks.toast }) }));
vi.mock('@/hooks/useEnvironmentProfile', () => ({
  useEnvironmentProfile: () => ({ profile: { siem_platforms: mocks.platforms }, isLoading: false }),
}));

const connection = (id: string, provider: string, over = {}) => ({
  id, provider, name: `${id} name`, status: 'connected', is_default: false, updated_at: '2026-12-01T00:00:00Z', ...over,
});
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
    expect(await screen.findByText('Each query is tested in mine name before you see it.')).toBeTruthy();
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
    expect(screen.getByText('Each query is tested in sentinel name before you see it.')).toBeTruthy();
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
    await waitFor(() => expect(mocks.list).toHaveBeenCalled());
    expect(screen.queryByText(/tested/)).toBeNull();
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
