import { describe, expect, it } from 'vitest';
import {
  PROVIDER_FIELDS, buildConfig, buildEditConfig, getEditFormValues, validateConnectionEdit, validateConnectionForm,
} from '../integrationFormConfig';
import type { Integration, IntegrationProvider } from '../../types';

const saved = (provider: IntegrationProvider, config: Record<string, unknown>, authType = 'oauth2_client_credentials') =>
  ({ id: 'connection', provider, config, auth_type: authType }) as unknown as Integration;

const elasticConfig = {
  host: 'kibana.example.test', port: 443, ssl: true, elasticsearchUrl: 'https://es.example.test', spaceId: 'soc',
};

const CASES: Array<[IntegrationProvider, Record<string, unknown>, string]> = [
  ['splunk', { host: 'splunk.example.test', port: 8443, app: 'search', owner: 'nobody', ssl: false }, 'basic'],
  ['sentinel', { tenantId: 't', subscriptionId: 's', resourceGroup: 'r', workspaceName: 'w' }, 'oauth2_client_credentials'],
  ['defender_xdr', { tenantId: 't' }, 'oauth2_client_credentials'],
  ['elastic', elasticConfig, 'api_key'],
  ['crowdstrike', { baseUrl: 'https://api.us-2.crowdstrike.com', repository: 'third-party', customerId: 'c' },
    'oauth2_client_credentials'],
  ['chronicle', { region: 'europe', customerId: 'c', projectId: 'p', instanceId: 'i' }, 'api_key'],
  ['github', { owner: 'o', repo: 'r', branch: 'main' }, 'token'],
  ['gitlab', { host: 'gitlab.example.test', projectId: '1', branch: 'main' }, 'token'],
  ['jira', { host: 'jira.example.test', projectKey: 'DET' }, 'api_key'],
  ['slack', { channel: '#detections' }, 'webhook'],
];

const credentialKeys = (provider: string) =>
  PROVIDER_FIELDS[provider].filter((field) => field.isCredential).map((field) => field.key);

describe('editing a saved connection', () => {
  it.each(CASES)('prefills every %s setting and no credential', (provider, config, authType) => {
    const values = getEditFormValues(saved(provider, config, authType));
    for (const field of PROVIDER_FIELDS[provider].filter((f) => f.isConfig)) {
      expect(values[field.key]).toBe(config[field.key]);
    }
    for (const key of credentialKeys(provider)) expect(values).not.toHaveProperty(key);
    expect(buildConfig(provider, values)).toEqual(config);
  });

  it.each([
    [elasticConfig, 'https://kibana.example.test'],
    [{ host: 'kibana.example.test', port: 9243, ssl: true }, 'https://kibana.example.test:9243'],
    [{ host: 'kibana.example.test', port: 80, ssl: false }, 'http://kibana.example.test'],
    [{ host: 'kibana.example.test' }, 'https://kibana.example.test:5601'],
    [{ cloudId: 'name:abc' }, ''],
  ])('rebuilds the Kibana URL from %o', (config, url) => {
    expect(getEditFormValues(saved('elastic', config, 'api_key')).kibanaUrl).toBe(url);
  });

  it('takes the sign-in method from the saved auth type', () => {
    expect(getEditFormValues(saved('elastic', elasticConfig, 'basic')).authMethod).toBe('basic');
    expect(getEditFormValues(saved('elastic', elasticConfig, 'api_key')).authMethod).toBe('api_key');
    expect(getEditFormValues(saved('splunk', { host: 'h' }, 'token')).authMethod).toBe('token');
  });

  it('keeps saved settings the form does not show and adds no defaults that would move the address', () => {
    const config = { host: 'splunk.example.test', ssl: false, instanceId: 'kept', secretThing: 'x' };
    const integration = saved('splunk', config, 'token');
    expect(buildEditConfig(integration, getEditFormValues(integration)))
      .toEqual({ host: 'splunk.example.test', ssl: false, instanceId: 'kept' });
  });

  it('replaces an old Elastic Cloud ID once a Kibana URL is given', () => {
    const integration = saved('elastic', { cloudId: 'name:abc', spaceId: 'soc' }, 'api_key');
    const values = { ...getEditFormValues(integration), kibanaUrl: 'https://kibana.example.test' };
    expect(buildEditConfig(integration, values))
      .toEqual({ host: 'kibana.example.test', port: 443, ssl: true, spaceId: 'soc' });
  });

  const pasted = (changes: Record<string, string>) => {
    const integration = saved('elastic', elasticConfig, 'api_key');
    const values = { ...getEditFormValues(integration), ...changes };
    return { error: validateConnectionEdit(integration, values), config: buildEditConfig(integration, values) };
  };
  const SPACED = 'https://kibana.example.test/s/other/app/security';
  const CONFLICT = 'The Kibana URL and the Space ID name different spaces. Use one of them.';

  it('takes the space from a pasted URL while the Space ID is as prefilled', () => {
    expect(pasted({ kibanaUrl: SPACED })).toMatchObject({ error: null, config: { spaceId: 'other' } });
    expect(pasted({ kibanaUrl: SPACED, spaceId: 'other' })).toMatchObject({ error: null, config: { spaceId: 'other' } });
    expect(pasted({ kibanaUrl: SPACED, spaceId: '' })).toMatchObject({ error: null, config: { spaceId: 'other' } });
  });

  it('refuses a URL and a changed Space ID that name different spaces', () => {
    expect(pasted({ kibanaUrl: SPACED, spaceId: 'third' }).error).toBe(CONFLICT);
  });

  it('leaves a new connection preferring the Space ID over the URL', () => {
    const values = { kibanaUrl: SPACED, spaceId: 'third', authMethod: 'api_key', apiKey: 'ZW5jb2RlZA==' };
    expect(validateConnectionForm('elastic', values)).toBeNull();
    expect(buildConfig('elastic', values)).toMatchObject({ spaceId: 'third' });
  });

  it('keeps the saved spelling of an Elastic host, so an untouched save is not a new address', () => {
    const config = { ...elasticConfig, host: 'Kibana.Example.test' };
    const integration = saved('elastic', config, 'api_key');
    const values = getEditFormValues(integration);
    expect(validateConnectionEdit(integration, values)).toBeNull();
    expect(buildEditConfig(integration, values)).toEqual(config);
  });

  it('drops an optional setting the user cleared', () => {
    const integration = saved('elastic', elasticConfig, 'api_key');
    const values = { ...getEditFormValues(integration), elasticsearchUrl: '', spaceId: '' };
    expect(buildEditConfig(integration, values)).toEqual({ host: 'kibana.example.test', port: 443, ssl: true });
  });
});

describe('validateConnectionEdit', () => {
  const PARTIAL = 'Fill in every credential field, or leave them all blank to keep the saved ones.';
  const AGAIN = 'Enter the credentials again to use a different address or sign-in method.';
  const elastic = saved('elastic', elasticConfig, 'api_key');
  const sentinel = saved('sentinel', CASES[1][1]);
  const check = (integration: Integration, changes: Record<string, string>) =>
    validateConnectionEdit(integration, { ...getEditFormValues(integration), ...changes });

  it.each(CASES)('accepts an untouched %s connection', (provider, config, authType) => {
    expect(check(saved(provider, config, authType), {})).toBeNull();
  });

  it('wants all credential fields or none, counting the plain-text ones', () => {
    expect(check(sentinel, { clientId: 'id' })).toBe(PARTIAL);
    expect(check(sentinel, { clientId: 'id', clientSecret: '  ' })).toBe(PARTIAL);
    expect(check(sentinel, { clientId: 'id', clientSecret: 'fixture' })).toBeNull();
    expect(check(saved('splunk', CASES[0][1], 'basic'), { password: 'fixture' })).toBe(PARTIAL);
  });

  it('asks for the credentials again for a new address or sign-in method', () => {
    expect(check(elastic, { kibanaUrl: 'https://other.example.test' })).toBe(AGAIN);
    expect(check(elastic, { authMethod: 'basic' })).toBe(AGAIN);
    expect(check(elastic, { kibanaUrl: 'https://other.example.test', apiKey: 'ZW5jb2RlZA==' })).toBeNull();
    expect(check(saved('splunk', CASES[0][1], 'basic'), { authMethod: 'token' })).toBe(AGAIN);
    expect(check(elastic, { spaceId: 'other' })).toBeNull();
  });

  it('still applies the Elastic URL and API key checks', () => {
    expect(check(elastic, { kibanaUrl: 'kibana.example.test' })).toMatch(/full Kibana URL/);
    expect(check(elastic, { apiKey: 'id:key' })).toMatch(/Encoded/);
    expect(check(saved('elastic', { cloudId: 'name:abc' }, 'api_key'), {})).toMatch(/full Kibana URL/);
  });

  it('does not allow a required setting to be blank', () => {
    expect(check(sentinel, { workspaceName: ' ' })).toBe('Fill in Workspace Name.');
  });
});
