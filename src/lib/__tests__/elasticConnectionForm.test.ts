import { describe, expect, it } from 'vitest';
import {
  PROVIDER_FIELDS, buildConfig, buildCredentials, getDefaultFormValues, validateConnectionForm,
} from '../integrationFormConfig';
import { elasticEndpoint } from '../../../supabase/functions/_shared/siem-providers';

const KIBANA = 'https://my-deployment.kb.us-central1.gcp.cloud.es.io';
const SEARCH = 'https://my-deployment.es.us-central1.gcp.cloud.es.io';
const form = (values: Record<string, string>) => ({
  ...getDefaultFormValues('elastic'), kibanaUrl: KIBANA, elasticsearchUrl: SEARCH, apiKey: 'ZW5jb2RlZA==', ...values,
});

describe('Elastic connection form', () => {
  it('asks for endpoint URLs, not the Cloud ID that only Beats and Logstash use', () => {
    const keys = PROVIDER_FIELDS.elastic.map((field) => field.key);
    expect(keys).toEqual(expect.arrayContaining(['kibanaUrl', 'elasticsearchUrl', 'apiKey', 'spaceId']));
    expect(keys).not.toContain('cloudId');
  });

  it('stores the Kibana URL as the host, port and ssl the backend already reads', () => {
    const config = buildConfig('elastic', form({}));
    expect(config).toEqual({
      host: 'my-deployment.kb.us-central1.gcp.cloud.es.io', port: 443, ssl: true, elasticsearchUrl: SEARCH,
    });
    expect(elasticEndpoint(config)).toBe(`${KIBANA}:443`);
  });

  it('keeps an explicit port and plain http', () => {
    expect(buildConfig('elastic', form({ kibanaUrl: `${KIBANA}:9243/` }))).toMatchObject({ port: 9243, ssl: true });
    expect(buildConfig('elastic', form({ kibanaUrl: 'http://kibana.example.com:5601' })))
      .toMatchObject({ host: 'kibana.example.com', port: 5601, ssl: false });
  });

  it('accepts a URL copied from the browser and takes the space from it', () => {
    expect(buildConfig('elastic', form({ kibanaUrl: `${KIBANA}/s/soc-team/app/security/rules?x=1` })))
      .toMatchObject({ host: 'my-deployment.kb.us-central1.gcp.cloud.es.io', spaceId: 'soc-team' });
    expect(buildConfig('elastic', form({ kibanaUrl: `${KIBANA}/s/soc-team/app/home`, spaceId: 'other' })))
      .toMatchObject({ spaceId: 'other' });
  });

  it('trims a trailing slash from the Elasticsearch URL and omits it when blank', () => {
    expect(buildConfig('elastic', form({ elasticsearchUrl: ` ${SEARCH}/ ` })).elasticsearchUrl).toBe(SEARCH);
    expect(buildConfig('elastic', form({ elasticsearchUrl: '' }))).not.toHaveProperty('elasticsearchUrl');
  });

  it('strips whitespace and a pasted ApiKey prefix', () => {
    expect(buildCredentials('elastic', form({ apiKey: ' ApiKey ZW5jb2RlZA==\n' }))).toEqual({ apiKey: 'ZW5jb2RlZA==' });
  });

  it('never puts credentials in the stored config', () => {
    expect(JSON.stringify(buildConfig('elastic', form({})))).not.toContain('ZW5jb2RlZA==');
  });

  it.each([
    ['a missing Kibana URL', { kibanaUrl: '' }, /Kibana URL/],
    ['a hostname without a scheme', { kibanaUrl: 'my-deployment.kb.example.com' }, /https:\/\//],
    ['a custom base path', { kibanaUrl: 'https://example.com/kibana' }, /base path/],
    ['the Elasticsearch URL in the Kibana field', { kibanaUrl: SEARCH }, /Elasticsearch endpoint/],
    ['the Kibana URL in the Elasticsearch field', { elasticsearchUrl: KIBANA }, /Kibana endpoint/],
    ['a path on the Elasticsearch URL', { elasticsearchUrl: `${SEARCH}/logs-*` }, /Elasticsearch URL/],
    ['credentials embedded in a URL', { kibanaUrl: 'https://user:pass@example.com' }, /username or password/],
    ['a missing API key', { apiKey: '' }, /API key/],
    ['an unencoded id:api_key pair', { apiKey: 'abc:def' }, /Encoded/],
    ['basic auth without a password', { authMethod: 'basic', username: 'elastic', password: '' }, /password/],
  ])('rejects %s', (_label, values, message) => {
    expect(validateConnectionForm('elastic', form(values as Record<string, string>))).toMatch(message);
  });

  it('accepts a complete form and leaves other providers unvalidated', () => {
    expect(validateConnectionForm('elastic', form({}))).toBeNull();
    expect(validateConnectionForm('elastic', form({ elasticsearchUrl: '' }))).toBeNull();
    expect(validateConnectionForm('splunk', {})).toBeNull();
  });
});
