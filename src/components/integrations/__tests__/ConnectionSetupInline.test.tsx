import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Integration } from '../../../types';
import { ConnectionSetupInline } from '../ConnectionSetupInline';

const service = vi.hoisted(() => ({
  createIntegration: vi.fn(), updateCredentials: vi.fn(), testConnection: vi.fn(),
  testConnectionDraft: vi.fn(), deleteIntegration: vi.fn(),
}));
vi.mock('../../../lib/integrationService', () => ({ integrationService: service }));

const config = { host: 'kibana.example.test', port: 443, ssl: true, spaceId: 'soc' };
const integration = { id: 'connection', provider: 'elastic', config, auth_type: 'api_key' } as unknown as Integration;
const ok = { success: true, message: 'Connected to Elastic Security', latency_ms: 1 };
const failed = { success: false, message: 'Elastic error 401', latency_ms: 1 };
const onConnected = vi.fn();
const onCancel = vi.fn();
const onSaved = vi.fn();

const form = (saved: Integration) => (
  <ConnectionSetupInline provider="elastic" providerDisplayName="Elastic" integration={saved}
    onConnected={onConnected} onCancel={onCancel} onSaved={onSaved} />
);
const edit = () => render(form(integration));
const input = (label: RegExp) => screen.getByText(label, { selector: 'label' })
  .parentElement!.querySelector('input')!;
const type = (label: RegExp, value: string) => fireEvent.change(input(label), { target: { value } });
const click = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  vi.resetAllMocks();
  service.updateCredentials.mockImplementation(async (_id, next) => ({ ...integration, config: next }));
  service.testConnection.mockResolvedValue(ok);
  service.testConnectionDraft.mockResolvedValue(ok);
});

describe('ConnectionSetupInline, editing', () => {
  it('editing shows the saved settings', () => {
    edit();
    expect(input(/^Kibana URL/).value).toBe('https://kibana.example.test');
    expect(input(/^Kibana Space ID/).value).toBe('soc');
    expect(input(/^API Key/).value).toBe('');
    expect(input(/^API Key/).placeholder).toBe('Leave blank to keep the saved one');
    expect(screen.queryByText('Connection Name')).toBeNull();
  });

  it('testing an edit saves nothing', async () => {
    edit();
    type(/^Kibana Space ID/, 'other');
    click(/test connection/i);
    await screen.findByText('Connection Successful');
    expect(service.testConnectionDraft).toHaveBeenCalledWith('connection', { ...config, spaceId: 'other' }, undefined);
    expect(service.updateCredentials).not.toHaveBeenCalled();
    expect(service.createIntegration).not.toHaveBeenCalled();
    expect(service.testConnection).not.toHaveBeenCalled();
  });

  it('saving without testing saves the change', async () => {
    edit();
    type(/^Kibana Space ID/, 'other');
    click(/save changes/i);
    await waitFor(() => expect(onConnected).toHaveBeenCalled());
    expect(service.updateCredentials)
      .toHaveBeenCalledWith('connection', { ...config, spaceId: 'other' }, undefined, undefined, undefined, config);
    expect(service.testConnection).toHaveBeenCalledWith('connection');
  });

  it('refuses to save a new address without the credentials', async () => {
    edit();
    type(/^Kibana URL/, 'https://other.example.test');
    click(/save changes/i);
    expect(screen.getByText('Enter the credentials again to use a different address or sign-in method.')).toBeTruthy();
    expect(service.updateCredentials).not.toHaveBeenCalled();
  });

  it('a saved connection that fails its test stays open and says so', async () => {
    service.testConnection.mockResolvedValue(failed);
    edit();
    type(/^Kibana URL/, 'https://other.example.test');
    type(/^API Key/, 'ZW5jb2RlZA==');
    click(/save changes/i);
    await screen.findByText('Saved, but the connection test failed.');
    expect(screen.getByText('Elastic error 401')).toBeTruthy();
    expect(onConnected).not.toHaveBeenCalled();
    expect(input(/^Kibana URL/).value).toBe('https://other.example.test');
    expect(input(/^API Key/).value).toBe('ZW5jb2RlZA==');
    expect(service.updateCredentials).toHaveBeenCalledWith('connection',
      { ...config, host: 'other.example.test' }, { apiKey: 'ZW5jb2RlZA==' }, undefined, 'api_key', config);

    // The new address is now the saved one, so it no longer needs the key typed again.
    type(/^API Key/, '');
    service.testConnection.mockResolvedValue(ok);
    click(/save changes/i);
    await waitFor(() => expect(onConnected).toHaveBeenCalled());
  });

  it('says so when the follow-up test cannot run', async () => {
    service.testConnection.mockRejectedValue(new Error('No credentials found'));
    edit();
    click(/save changes/i);
    await screen.findByText('Saved, but the connection test failed. No credentials found');
    expect(onConnected).not.toHaveBeenCalled();
  });

  it('refreshes the parent as soon as the save lands, and again when the test fails', async () => {
    let finishTest: (result: typeof failed) => void = () => {};
    service.testConnection.mockReturnValue(new Promise(resolve => { finishTest = resolve; }));
    edit();
    click(/save changes/i);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    finishTest(failed);
    await screen.findByText('Saved, but the connection test failed.');
    expect(onSaved).toHaveBeenCalledTimes(2);
    click(/cancel/i);
    await waitFor(() => expect(onCancel).toHaveBeenCalled());
    expect(onSaved).toHaveBeenCalledTimes(2);
    expect(service.deleteIntegration).not.toHaveBeenCalled();
  });

  it('names every field for screen readers', () => {
    edit();
    expect(screen.getByLabelText(/^Kibana URL/)).toBe(input(/^Kibana URL/));
    expect(screen.getByLabelText(/^API Key/)).toBe(input(/^API Key/));
  });

  it('a new connection saved after its form closed refreshes the page and closes nothing', async () => {
    let finishSave: (saved: Integration) => void = () => {};
    service.createIntegration.mockReturnValue(new Promise(resolve => { finishSave = resolve; }));
    const view = render(<ConnectionSetupInline provider="elastic" providerDisplayName="Elastic"
      onConnected={onConnected} onCancel={onCancel} onSaved={onSaved} />);
    type(/^Kibana URL/, 'https://kibana.example.test');
    type(/^API Key/, 'ZW5jb2RlZA==');
    click(/^save|^connect/i);
    await waitFor(() => expect(service.createIntegration).toHaveBeenCalled());
    view.unmount();
    await act(async () => finishSave(integration));
    expect(onConnected).not.toHaveBeenCalled();
    expect(onSaved).toHaveBeenCalled();
  });

  it('does not refresh the parent again once the form is gone', async () => {
    let failTest: (error: Error) => void = () => {};
    service.testConnection.mockReturnValue(new Promise((_resolve, reject) => { failTest = reject; }));
    const view = edit();
    click(/save changes/i);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    view.unmount();
    await act(async () => failTest(new Error('late')));
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('a successful test that ends after the form is gone only refreshes the parent', async () => {
    let finishTest: (result: typeof ok) => void = () => {};
    service.testConnection.mockReturnValue(new Promise(resolve => { finishTest = resolve; }));
    const view = edit();
    click(/save changes/i);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    view.unmount();
    await act(async () => finishTest(ok));
    expect(onConnected).not.toHaveBeenCalled();
    expect(onSaved).toHaveBeenCalledTimes(2);
  });

  it('keeps what was typed when the parent hands over the refreshed record', () => {
    const view = edit();
    type(/^Kibana Space ID/, 'typed');
    type(/^API Key/, 'ZW5jb2RlZA==');
    view.rerender(form({ ...integration, config: { ...config, spaceId: 'other' } } as unknown as Integration));
    expect(input(/^Kibana Space ID/).value).toBe('typed');
    expect(input(/^API Key/).value).toBe('ZW5jb2RlZA==');
  });

  it('tests the draft again after a save whose test failed', async () => {
    service.testConnection.mockResolvedValue(failed);
    edit();
    type(/^Kibana URL/, 'https://other.example.test');
    type(/^API Key/, 'ZW5jb2RlZA==');
    click(/save changes/i);
    await screen.findByText('Saved, but the connection test failed.');
    type(/^API Key/, '');
    click(/test connection/i);
    await screen.findByText('Connection Successful');
    expect(screen.queryByText('Saved, but the connection test failed.')).toBeNull();
    expect(service.testConnectionDraft)
      .toHaveBeenCalledWith('connection', { ...config, host: 'other.example.test' }, undefined);
    expect(service.updateCredentials).toHaveBeenCalledTimes(1);
  });

  it('saves the space named by a pasted URL, also on the next save', async () => {
    service.testConnection.mockResolvedValue(failed);
    edit();
    type(/^Kibana URL/, 'https://kibana.example.test/s/other');
    click(/save changes/i);
    await screen.findByText('Saved, but the connection test failed.');
    click(/save changes/i);
    await waitFor(() => expect(service.updateCredentials).toHaveBeenCalledTimes(2));
    for (const call of service.updateCredentials.mock.calls) expect(call[1]).toEqual({ ...config, spaceId: 'other' });
  });

  it('counts a connection that cannot be tested as saved', async () => {
    service.testConnection.mockResolvedValue({ ...failed, code: 'TEST_NOT_SUPPORTED' });
    edit();
    click(/save changes/i);
    await waitFor(() => expect(onConnected).toHaveBeenCalled());
  });

  it('shows why a save was refused', async () => {
    service.updateCredentials.mockRejectedValue(new Error('Enter the credentials again to use a different address.'));
    edit();
    click(/save changes/i);
    await screen.findByText('Enter the credentials again to use a different address.');
    expect(onSaved).not.toHaveBeenCalled();
    expect(service.testConnection).not.toHaveBeenCalled();
    expect(onConnected).not.toHaveBeenCalled();
  });
});

describe('ConnectionSetupInline, new connection', () => {
  it('new connections behave as before: create on test, then save', async () => {
    service.createIntegration.mockResolvedValue({ id: 'created' });
    render(<ConnectionSetupInline provider="elastic" providerDisplayName="Elastic"
      onConnected={onConnected} onCancel={onCancel} />);
    type(/^Kibana URL/, 'https://kibana.example.test');
    type(/^API Key/, 'ZW5jb2RlZA==');
    click(/test connection/i);
    await screen.findByText('Connection Successful');
    expect(service.createIntegration).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Elastic Production', authType: 'api_key', credentials: { apiKey: 'ZW5jb2RlZA==' },
    }));
    expect(service.testConnection).toHaveBeenCalledWith('created');
    click(/save connection/i);
    await waitFor(() => expect(onConnected).toHaveBeenCalled());
    expect(service.updateCredentials).toHaveBeenCalledWith('created', undefined, undefined, 'Elastic Production');
    expect(service.testConnectionDraft).not.toHaveBeenCalled();
  });
});
