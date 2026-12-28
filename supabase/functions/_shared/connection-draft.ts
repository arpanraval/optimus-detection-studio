/** Rules for saving and testing a connection. Kept pure: the edge function, Vitest and the browser import it. */

/** Config fields a client may set; anything else is dropped to prevent mass assignment.
 *  MUST stay in sync with the isConfig keys in integrationFormConfig.ts PROVIDER_FIELDS. */
export const CONNECTION_CONFIG_KEYS: readonly string[] = [
  'host', 'port', 'ssl', 'app', 'owner',
  'tenantId', 'subscriptionId', 'resourceGroup', 'workspaceName',
  'cloudId', 'elasticsearchUrl', 'spaceId', 'baseUrl', 'customerId', 'region', 'instanceId',
  'repo', 'branch', 'projectId', 'projectKey', 'channel', 'repository',
];

/** The fields that decide which server receives the credentials.
 *  The database trigger forget_credentials_on_new_address uses the same list. */
export const ADDRESS_KEYS = ['host', 'port', 'ssl', 'baseUrl', 'elasticsearchUrl', 'tenantId', 'region', 'cloudId'];

export function pickConnectionConfig(raw: Record<string, unknown>): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  for (const key of CONNECTION_CONFIG_KEYS) {
    if (key in raw) config[key] = raw[key];
  }
  return config;
}

export const INVALID_SETTINGS = 'The connection settings are not valid.';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** False when `config` or `credentials` was sent as something other than an object. */
export function hasValidShape(body: { config?: unknown; credentials?: unknown }): boolean {
  return [body.config, body.credentials].every((value) => value === undefined || value === null || isPlainObject(value));
}

/** An address of another type could look equal as a string and still send the request somewhere else. */
function hasValidAddress(config: Record<string, unknown>): boolean {
  return ADDRESS_KEYS.every((key) => {
    const value = config[key];
    if (value === undefined || value === null || typeof value === 'boolean') return true;
    return key !== 'ssl' && (typeof value === 'string' || typeof value === 'number');
  });
}

/** True when the draft points somewhere else, so the stored credentials must not be sent to it. */
export function needsCredentials(saved: Record<string, unknown>, draft: Record<string, unknown>): boolean {
  return ADDRESS_KEYS.some((key) => key === 'ssl'
    // The vendor calls use https unless ssl is the boolean false.
    ? (saved.ssl !== false) !== (draft.ssl !== false)
    : String(saved[key] ?? '') !== String(draft[key] ?? ''));
}

export const SETTINGS_CHANGED =
  'These settings were changed somewhere else after you opened this form. Close it and open it again to see them.';

/** True when both hold the same connection settings. The order of the keys means nothing. */
export function sameSettings(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return CONNECTION_CONFIG_KEYS.every((key) => JSON.stringify(a[key] ?? null) === JSON.stringify(b[key] ?? null));
}

/** Blank form fields are not credentials: at least one value has to be filled in. */
export function hasCredentials(credentials: unknown): boolean {
  return isPlainObject(credentials) &&
    Object.values(credentials).some((value) => typeof value === 'string' && value.trim() !== '');
}

/** What a draft should run with. `credentials: null` means use the stored ones. */
export function resolveDraft(
  saved: Record<string, unknown>,
  body: { config?: Record<string, unknown> | null; credentials?: Record<string, string> | null },
): { config: Record<string, unknown>; credentials: Record<string, string> | null } | { error: string } {
  if (!hasValidShape(body) || !hasValidAddress(body.config ?? {})) return { error: INVALID_SETTINGS };
  const config = body.config ? pickConnectionConfig(body.config) : saved;
  const credentials = hasCredentials(body.credentials) ? body.credentials! : null;
  if (!credentials && needsCredentials(saved, config)) {
    return { error: 'Enter the credentials again to use a different address.' };
  }
  return { config, credentials };
}
