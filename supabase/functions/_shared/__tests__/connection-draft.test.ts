import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ADDRESS_KEYS, CONNECTION_CONFIG_KEYS, hasCredentials, needsCredentials, pickConnectionConfig, resolveDraft,
  sameSettings,
} from '../connection-draft';

const saved = {
  host: 'kibana.example.test', port: 443, ssl: true, spaceId: 'default',
  elasticsearchUrl: 'https://search.example.test',
};

describe('pickConnectionConfig', () => {
  it('keeps the CrowdStrike repository and drops unknown keys', () => {
    expect(pickConnectionConfig({ repository: 'investigate_view', token: 'secret', extra: 1 }))
      .toEqual({ repository: 'investigate_view' });
  });

  it('allows every address field, so a saved address is never dropped', () => {
    for (const key of ['host', 'port', 'ssl', 'baseUrl', 'elasticsearchUrl', 'tenantId', 'region', 'cloudId']) {
      expect(CONNECTION_CONFIG_KEYS).toContain(key);
    }
  });
});

describe('needsCredentials', () => {
  it('is false for the same config', () => {
    expect(needsCredentials(saved, { ...saved })).toBe(false);
  });

  it.each(['host', 'port', 'baseUrl', 'elasticsearchUrl', 'tenantId', 'region', 'cloudId'])(
    'is true when %s changes', (key) => {
      expect(needsCredentials({ ...saved, [key]: 'before' }, { ...saved, [key]: 'after' })).toBe(true);
    });

  it('reads ssl the way the vendor calls do: only the boolean false turns it off', () => {
    expect(needsCredentials({ ssl: true }, { ssl: false })).toBe(true);
    expect(needsCredentials({ ssl: 'false' }, { ssl: false })).toBe(true);
    expect(needsCredentials({}, { ssl: false })).toBe(true);
    expect(needsCredentials({}, { ssl: true })).toBe(false);
  });

  it('compares values as strings', () => {
    expect(needsCredentials(saved, { ...saved, port: '443', ssl: 'true' })).toBe(false);
  });

  it('treats missing, null and empty string as equal', () => {
    expect(needsCredentials({ cloudId: null, region: '' }, {})).toBe(false);
  });

  it('counts adding and removing an address', () => {
    const { elasticsearchUrl: _removed, ...without } = saved;
    expect(needsCredentials(saved, without)).toBe(true);
    expect(needsCredentials(without, saved)).toBe(true);
  });

  it.each(['spaceId', 'app', 'repository'])('is false when only %s changes', (key) => {
    expect(needsCredentials(saved, { ...saved, [key]: 'other' })).toBe(false);
  });
});

describe('resolveDraft', () => {
  const moved = { ...saved, host: 'elsewhere.example.test' };
  const error = 'Enter the credentials again to use a different address.';

  it('uses the stored credentials when none are sent', () => {
    expect(resolveDraft(saved, { config: { ...saved, spaceId: 'soc' } }))
      .toEqual({ config: { ...saved, spaceId: 'soc' }, credentials: null });
  });

  it('uses the saved config when only credentials are sent', () => {
    expect(resolveDraft(saved, { credentials: { apiKey: 'new' } }))
      .toEqual({ config: saved, credentials: { apiKey: 'new' } });
  });

  it('refuses a new address without credentials', () => {
    expect(resolveDraft(saved, { config: moved })).toEqual({ error });
  });

  it('counts empty credentials as none', () => {
    expect(resolveDraft(saved, { config: moved, credentials: {} })).toEqual({ error });
    expect(resolveDraft(saved, { config: saved, credentials: {} })).toEqual({ config: saved, credentials: null });
  });

  it('accepts a new address with credentials and drops unknown config keys', () => {
    expect(resolveDraft(saved, { config: { ...moved, unknown: 'x' }, credentials: { apiKey: 'new' } }))
      .toEqual({ config: moved, credentials: { apiKey: 'new' } });
  });
});

describe('hasCredentials', () => {
  it.each([undefined, null, {}, { token: '' }, { token: '  ' }, { username: '', password: ' ' }, { token: 1 }, 'x', [['x']]])(
    'is false for %o', (value) => {
      expect(hasCredentials(value)).toBe(false);
    });

  it('is true when any value is a non-blank string', () => {
    expect(hasCredentials({ username: '', password: 'p' })).toBe(true);
  });
});

describe('resolveDraft with wrong types', () => {
  const invalid = { error: 'The connection settings are not valid.' };
  const credentials = { token: 'new' };

  it.each([
    { port: [] }, { host: ['kibana.example.test'] }, { region: {} }, { ssl: 'false' }, { ssl: 0 },
  ])('refuses the address value %o even with credentials', (value) => {
    expect(resolveDraft(saved, { config: { ...saved, ...value }, credentials })).toEqual(invalid);
  });

  it.each(['', 'host', 0, false, [[]]])('refuses config or credentials of %o', (value) => {
    expect(resolveDraft(saved, { config: value as never })).toEqual(invalid);
    expect(resolveDraft(saved, { credentials: value as never })).toEqual(invalid);
  });

  it('accepts null and missing address values', () => {
    expect(resolveDraft({}, { config: { port: null, ssl: null } })).not.toHaveProperty('error');
  });
});

it('uses the same address fields as the database trigger that deletes credentials', () => {
  const sql = readFileSync('supabase/schema.sql', 'utf8');
  const body = sql.slice(sql.indexOf('FUNCTION public.forget_credentials_on_new_address()'));
  const listed = /unnest\(ARRAY\[([^\]]+)\]\)/.exec(body)![1].match(/\w+/g)!;
  expect([...listed, 'ssl'].sort()).toEqual([...ADDRESS_KEYS].sort());
});

describe('sameSettings', () => {
  it('ignores key order and unknown keys, and sees any changed setting', () => {
    expect(sameSettings({ host: 'a', port: 443 }, { port: 443, host: 'a', last_seen: 'x' })).toBe(true);
    expect(sameSettings({ host: 'a' }, { host: 'a', port: null })).toBe(true);
    expect(sameSettings({ host: 'a', spaceId: 'soc' }, { host: 'a', spaceId: 'other' })).toBe(false);
    expect(sameSettings({ host: 'a', spaceId: 'soc' }, { host: 'a' })).toBe(false);
  });
});
