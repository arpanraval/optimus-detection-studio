/** Rules for saving and testing a connection. Kept pure: the edge function, Vitest and the browser import it. */

/** Config fields a client may set; anything else is dropped to prevent mass assignment.
 *  MUST stay in sync with the isConfig keys in integrationFormConfig.ts PROVIDER_FIELDS. */
export const CONNECTION_CONFIG_KEYS: readonly string[] = [
  'host', 'port', 'ssl', 'app', 'owner',
  'tenantId', 'subscriptionId', 'resourceGroup', 'workspaceName',
  'cloudId', 'elasticsearchUrl', 'spaceId', 'baseUrl', 'customerId', 'region', 'instanceId',
  'repo', 'branch', 'projectId', 'projectKey', 'channel', 'repository',
];

/** The fields that decide which server receives the credentials. */
const ADDRESS_KEYS = ['host', 'port', 'ssl', 'baseUrl', 'elasticsearchUrl', 'tenantId', 'region', 'cloudId'];

export function pickConnectionConfig(raw: Record<string, unknown>): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  for (const key of CONNECTION_CONFIG_KEYS) {
    if (key in raw) config[key] = raw[key];
  }
  return config;
}

/** True when the draft points somewhere else, so the stored credentials must not be sent to it. */
export function needsCredentials(saved: Record<string, unknown>, draft: Record<string, unknown>): boolean {
  return ADDRESS_KEYS.some((key) => String(saved[key] ?? '') !== String(draft[key] ?? ''));
}

export function hasCredentials(credentials: Record<string, string> | null | undefined): boolean {
  return !!credentials && Object.keys(credentials).length > 0;
}

/** What a draft should run with. `credentials: null` means use the stored ones. */
export function resolveDraft(
  saved: Record<string, unknown>,
  body: { config?: Record<string, unknown> | null; credentials?: Record<string, string> | null },
): { config: Record<string, unknown>; credentials: Record<string, string> | null } | { error: string } {
  const config = body.config ? pickConnectionConfig(body.config) : saved;
  const credentials = hasCredentials(body.credentials) ? body.credentials! : null;
  if (!credentials && needsCredentials(saved, config)) {
    return { error: 'Enter the credentials again to use a different address.' };
  }
  return { config, credentials };
}
