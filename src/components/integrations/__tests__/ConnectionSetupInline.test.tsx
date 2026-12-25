import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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

function edit() {
  render(<ConnectionSetupInline provider="elastic" providerDisplayName="Elastic" integration={integration}
    onConnected={onConnected} onCancel={onCancel} onSaved={onSaved} />);
}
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
      .toHaveBeenCalledWith('connection', { ...config, spaceId: 'other' }, undefined, undefined, undefined);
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
      { ...config, host: 'other.example.test' }, { apiKey: 'ZW5jb2RlZA==' }, undefined, 'api_key');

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

  it('refreshes the parent when a saved but failing connection is closed', async () => {
    service.testConnection.mockResolvedValue(failed);
    edit();
    click(/save changes/i);
    await screen.findByText('Saved, but the connection test failed.');
    click(/cancel/i);
    await waitFor(() => expect(onCancel).toHaveBeenCalled());
    expect(onSaved).toHaveBeenCalled();
    expect(service.deleteIntegration).not.toHaveBeenCalled();
  });

  it('leaves the parent alone when nothing was saved', async () => {
    edit();
    click(/cancel/i);
    await waitFor(() => expect(onCancel).toHaveBeenCalled());
    expect(onSaved).not.toHaveBeenCalled();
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
