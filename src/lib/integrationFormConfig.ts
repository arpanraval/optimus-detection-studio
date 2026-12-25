// Shared integration form field definitions and setup guides.
// Used by both ConnectionSetupInline and any future credential forms.

import type { Integration, IntegrationAuthType, IntegrationCategory } from '../types';
import { CONNECTION_CONFIG_KEYS, needsCredentials } from '../../supabase/functions/_shared/connection-draft';

// =============================================================================
// Field Definitions
// =============================================================================

export interface IntegrationFieldDef {
  key: string;
  label: string;
  type: 'text' | 'number' | 'password' | 'select' | 'checkbox';
  placeholder?: string;
  defaultValue?: string | number | boolean;
  required?: boolean;
  options?: { value: string; label: string }[];
  isCredential?: boolean;
  isConfig?: boolean;
}

export const PROVIDER_FIELDS: Record<string, IntegrationFieldDef[]> = {
  splunk: [
    { key: 'host', label: 'Host', type: 'text', placeholder: 'splunk.example.com', required: true, isConfig: true },
    { key: 'port', label: 'Port', type: 'number', defaultValue: 8089, isConfig: true },
    { key: 'authMethod', label: 'Auth Method', type: 'select', options: [
      { value: 'token', label: 'Token' },
      { value: 'basic', label: 'Username / Password' },
    ], defaultValue: 'token' },
    { key: 'token', label: 'Auth Token', type: 'password', placeholder: 'Splunk auth token', isCredential: true },
    { key: 'username', label: 'Username', type: 'text', isCredential: true },
    { key: 'password', label: 'Password', type: 'password', isCredential: true },
    { key: 'app', label: 'App Context', type: 'text', placeholder: 'search', defaultValue: 'search', isConfig: true },
    { key: 'owner', label: 'Owner', type: 'text', placeholder: 'admin', isConfig: true },
    { key: 'ssl', label: 'Use SSL', type: 'checkbox', defaultValue: true, isConfig: true },
  ],
  sentinel: [
    { key: 'tenantId', label: 'Tenant ID', type: 'text', placeholder: 'Azure AD tenant ID', required: true, isConfig: true },
    { key: 'subscriptionId', label: 'Subscription ID', type: 'text', placeholder: 'Azure subscription ID', required: true, isConfig: true },
    { key: 'resourceGroup', label: 'Resource Group', type: 'text', required: true, isConfig: true },
    { key: 'workspaceName', label: 'Workspace Name', type: 'text', required: true, isConfig: true },
    { key: 'clientId', label: 'Client ID (App Registration)', type: 'text', required: true, isCredential: true },
    { key: 'clientSecret', label: 'Client Secret', type: 'password', required: true, isCredential: true },
  ],
  defender_xdr: [
    { key: 'tenantId', label: 'Tenant ID', type: 'text', placeholder: 'Azure AD tenant ID', required: true, isConfig: true },
    { key: 'clientId', label: 'Client ID (App Registration)', type: 'text', required: true, isCredential: true },
    { key: 'clientSecret', label: 'Client Secret', type: 'password', required: true, isCredential: true },
  ],
  elastic: [
    // Elastic documents Cloud ID for Beats and Logstash only; API clients use the endpoint URLs.
    // https://www.elastic.co/docs/solutions/elasticsearch-solution-project/search-connection-details
    { key: 'kibanaUrl', label: 'Kibana URL', type: 'text', placeholder: 'https://my-deployment.kb.us-central1.gcp.cloud.es.io', required: true },
    { key: 'elasticsearchUrl', label: 'Elasticsearch URL (needed for pre-flight and fine-tuning)', type: 'text', placeholder: 'https://my-deployment.es.us-central1.gcp.cloud.es.io', isConfig: true },
    { key: 'authMethod', label: 'Auth Method', type: 'select', options: [
      { value: 'api_key', label: 'API Key' },
      { value: 'basic', label: 'Username / Password (not available on Serverless)' },
    ], defaultValue: 'api_key' },
    { key: 'apiKey', label: 'API Key (Encoded)', type: 'password', placeholder: 'Encoded API key', required: true, isCredential: true },
    { key: 'username', label: 'Username', type: 'text', required: true, isCredential: true },
    { key: 'password', label: 'Password', type: 'password', required: true, isCredential: true },
    { key: 'spaceId', label: 'Kibana Space ID', type: 'text', placeholder: 'Leave blank for the default space', isConfig: true },
  ],
  github: [
    { key: 'owner', label: 'Owner / Org', type: 'text', required: true, isConfig: true },
    { key: 'repo', label: 'Repository', type: 'text', required: true, isConfig: true },
    { key: 'branch', label: 'Branch', type: 'text', defaultValue: 'main', isConfig: true },
    { key: 'token', label: 'Personal Access Token', type: 'password', required: true, isCredential: true },
  ],
  gitlab: [
    { key: 'host', label: 'GitLab Host', type: 'text', placeholder: 'gitlab.com', defaultValue: 'gitlab.com', isConfig: true },
    { key: 'projectId', label: 'Project ID', type: 'text', required: true, isConfig: true },
    { key: 'branch', label: 'Branch', type: 'text', defaultValue: 'main', isConfig: true },
    { key: 'token', label: 'Personal Access Token', type: 'password', required: true, isCredential: true },
  ],
  jira: [
    { key: 'host', label: 'Jira Host', type: 'text', placeholder: 'yourteam.atlassian.net', required: true, isConfig: true },
    { key: 'projectKey', label: 'Project Key', type: 'text', placeholder: 'DET', required: true, isConfig: true },
    { key: 'email', label: 'Email', type: 'text', required: true, isCredential: true },
    { key: 'apiToken', label: 'API Token', type: 'password', required: true, isCredential: true },
  ],
  slack: [
    { key: 'channel', label: 'Default Channel', type: 'text', placeholder: '#detections', isConfig: true },
    { key: 'webhookUrl', label: 'Webhook URL', type: 'password', placeholder: 'https://hooks.slack.com/...', required: true, isCredential: true },
  ],
  crowdstrike: [
    { key: 'baseUrl', label: 'API Base URL', type: 'select', options: [
      { value: 'https://api.crowdstrike.com', label: 'US-1 (api.crowdstrike.com)' },
      { value: 'https://api.us-2.crowdstrike.com', label: 'US-2 (api.us-2.crowdstrike.com)' },
      { value: 'https://api.eu-1.crowdstrike.com', label: 'EU-1 (api.eu-1.crowdstrike.com)' },
      { value: 'https://api.laggar.gcw.crowdstrike.com', label: 'US-GOV-1 (GovCloud)' },
    ], defaultValue: 'https://api.crowdstrike.com', isConfig: true },
    { key: 'repository', label: 'NGSIEM Search Repository', type: 'select', options: [
      { value: 'search-all', label: 'All data (search-all)' },
      { value: 'investigate_view', label: 'Investigate (investigate_view)' },
      { value: 'third-party', label: 'Third-party data (third-party)' },
      { value: 'falcon_for_it_view', label: 'Falcon for IT (falcon_for_it_view)' },
      { value: 'forensics_view', label: 'Forensics (forensics_view)' },
    ], defaultValue: 'search-all', required: true, isConfig: true },
    { key: 'customerId', label: 'Customer ID (CID)', type: 'text', placeholder: '32-char hex (e.g. 619ef3d2... with or without -XX suffix)', required: true, isConfig: true },
    { key: 'clientId', label: 'API Client ID', type: 'text', placeholder: 'OAuth2 Client ID', required: true, isCredential: true },
    { key: 'clientSecret', label: 'API Client Secret', type: 'password', placeholder: 'OAuth2 Client Secret', required: true, isCredential: true },
  ],
  chronicle: [
    { key: 'region', label: 'Region', type: 'select', options: [
      { value: 'us', label: 'US (us-chronicle.googleapis.com)' },
      { value: 'europe', label: 'Europe (europe-chronicle.googleapis.com)' },
      { value: 'asia-southeast1', label: 'Asia Southeast (asia-southeast1-chronicle.googleapis.com)' },
    ], defaultValue: 'us', required: true, isConfig: true },
    { key: 'customerId', label: 'Customer ID', type: 'text', placeholder: 'Chronicle customer UUID', required: true, isConfig: true },
    { key: 'projectId', label: 'GCP Project ID', type: 'text', placeholder: 'my-gcp-project (optional)', isConfig: true },
    { key: 'instanceId', label: 'SecOps Instance ID', type: 'text', placeholder: 'Instance UUID (optional)', isConfig: true },
    { key: 'clientEmail', label: 'Service Account Email', type: 'text', placeholder: 'sa-name@project.iam.gserviceaccount.com', required: true, isCredential: true },
    { key: 'privateKey', label: 'Private Key (PEM)', type: 'password', placeholder: '-----BEGIN RSA PRIVATE KEY-----...', required: true, isCredential: true },
  ],
};

// =============================================================================
// Auth Type & Category Maps
// =============================================================================

export const PROVIDER_AUTH_TYPE: Record<string, IntegrationAuthType> = {
  splunk: 'token',
  sentinel: 'oauth2_client_credentials',
  defender_xdr: 'oauth2_client_credentials',
  elastic: 'api_key',
  crowdstrike: 'oauth2_client_credentials',
  chronicle: 'api_key',
  github: 'token',
  gitlab: 'token',
  jira: 'api_key',
  slack: 'webhook',
};

export const PROVIDER_CATEGORY: Record<string, IntegrationCategory> = {
  splunk: 'siem',
  sentinel: 'siem',
  defender_xdr: 'siem',
  elastic: 'siem',
  crowdstrike: 'siem',
  chronicle: 'siem',
  github: 'version_control',
  gitlab: 'version_control',
  azure_devops: 'version_control',
  jira: 'automation',
  slack: 'automation',
};

// =============================================================================
// Setup Guides
// =============================================================================

export interface SetupGuide {
  summary: string;
  docsUrl?: string;
  steps: string[];
  permissions?: string[];
  notes?: string[];
}

export const PROVIDER_SETUP_GUIDES: Record<string, SetupGuide> = {
  splunk: {
    summary: "You'll need a Splunk admin account or auth token with saved search permissions.",
    docsUrl: 'https://docs.splunk.com/Documentation/Splunk/latest/Security/UseAuthTokens',
    steps: [
      'Navigate to Settings \u2192 Tokens \u2192 New Token.',
      'Select a role with admin or power capabilities.',
      'Copy the token value.',
    ],
    notes: [
      'For Splunk Cloud, use the management port (8089).',
      'Self-signed certs are accepted in dev mode.',
    ],
  },
  sentinel: {
    summary: "You'll need an Azure AD App Registration with Sentinel Contributor role.",
    docsUrl: 'https://learn.microsoft.com/en-us/rest/api/securityinsights/',
    steps: [
      'Go to Azure Portal \u2192 App Registrations \u2192 New registration.',
      'Create a client secret under Certificates & Secrets.',
      'Assign "Microsoft Sentinel Contributor" role on the workspace.',
      'Find Tenant ID on the Overview page.',
      'Find Subscription ID, Resource Group, and Workspace in the Sentinel workspace overview.',
    ],
    permissions: ['SecurityInsights.ReadWrite.All (Application)'],
  },
  defender_xdr: {
    summary: "You'll need an Azure AD App Registration with Graph API permissions.",
    docsUrl: 'https://learn.microsoft.com/en-us/graph/api/resources/security-api-overview',
    steps: [
      'Go to Azure Portal \u2192 App Registrations \u2192 New registration.',
      'Add API permission \u2192 Microsoft Graph \u2192 Application \u2192 CustomDetection.ReadWrite.All.',
      'Grant admin consent.',
      'Create a client secret under Certificates & Secrets.',
      'Copy the Tenant ID from the Overview page.',
    ],
    permissions: ['CustomDetection.ReadWrite.All (Microsoft Graph, Application)'],
    notes: [
      'Permissions must be granted admin consent.',
      'The secret has an expiry \u2014 set a reminder to rotate it.',
    ],
  },
  elastic: {
    summary: "You'll need your Kibana URL, Elasticsearch URL and an encoded API key.",
    docsUrl: 'https://www.elastic.co/docs/deploy-manage/api-keys/elasticsearch-api-keys',
    steps: [
      'In the Elastic Cloud console, open your deployment or project and copy the Kibana and Elasticsearch endpoints.',
      'In Kibana, open the Help menu \u2192 Connection details \u2192 API key.',
      'Name the key, create it, and choose the Encoded format.',
      'Copy it straight away. Elastic shows it only once.',
    ],
    permissions: [
      'Kibana 9.4+: All on "Rules and Exceptions" and "Alerts" (9.3: "Rules, Alerts, and Exceptions"; 9.0-9.2: "Security")',
      'Index: read, view_index_metadata on the log indices your rules search',
    ],
    notes: [
      'Use a key created inside the deployment or project. On Elastic Cloud Hosted, organization-level Cloud API keys cannot call Kibana or Elasticsearch.',
      'Serverless keys created from Connection details expire after 90 days.',
    ],
  },
  github: {
    summary: "You'll need a Personal Access Token (classic) with repo scope.",
    docsUrl: 'https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens',
    steps: [
      'Go to github.com \u2192 Settings \u2192 Developer settings \u2192 Personal access tokens \u2192 Tokens (classic).',
      'Click Generate new token.',
      'Select the repo scope (full control of private repos).',
      'Copy the token.',
    ],
  },
  gitlab: {
    summary: "You'll need a Project Access Token with API scope.",
    docsUrl: 'https://docs.gitlab.com/ee/user/project/settings/project_access_tokens.html',
    steps: [
      'Go to your GitLab project \u2192 Settings \u2192 Access Tokens \u2192 Add new token.',
      'Select the api scope and Maintainer role.',
      'Copy the token.',
      "Find Project ID on the project's main page (below the name).",
    ],
  },
  jira: {
    summary: "You'll need a Jira API token for your Atlassian account.",
    docsUrl: 'https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/',
    steps: [
      'Go to id.atlassian.com \u2192 Security \u2192 API tokens \u2192 Create API token.',
      'Copy the token.',
      'Use the email associated with your Atlassian account.',
      'Find your project key in the Jira project settings.',
    ],
  },
  slack: {
    summary: "You'll need an Incoming Webhook URL for your Slack workspace.",
    docsUrl: 'https://api.slack.com/messaging/webhooks',
    steps: [
      'Go to api.slack.com/apps \u2192 Create New App \u2192 From scratch.',
      'Enable Incoming Webhooks in the Features section.',
      'Add a new webhook to your target channel.',
      'Copy the webhook URL.',
    ],
  },
  crowdstrike: {
    summary: "You'll need a CrowdStrike API Client with Correlation Rules and NGSIEM read/write scopes.",
    docsUrl: 'https://www.falconpy.io/Service-Collections/Correlation-Rules.html',
    steps: [
      'Go to Falcon Console \u2192 Support and resources \u2192 API Clients and Keys.',
      'Click Add new API client.',
      'Give it a name and description.',
      'Under Scope, grant Correlation Rules: Read and Write.',
      'For pre-flight query execution, also grant NGSIEM: Read and Write.',
      'Copy the Client ID and Client Secret.',
      'Note your cloud region (US-1, US-2, EU-1, or US-GOV-1) from the console URL.',
      'Find your Customer ID (CID) under Sensor Downloads or Host Setup.',
    ],
    permissions: ['Correlation Rules: Read, Write', 'NGSIEM: Read, Write'],
    notes: [
      'Your cloud region determines the API base URL \u2014 check your Falcon console URL.',
      'CID is a 32-character hex string unique to your environment.',
      'Max 750 active rules per CID. New rules beyond this limit are auto-deactivated.',
    ],
  },
  chronicle: {
    summary: "You'll need a GCP service account with Chronicle API access.",
    docsUrl: 'https://cloud.google.com/chronicle/docs/reference/rest',
    steps: [
      'Go to GCP Console \u2192 IAM & Admin \u2192 Service Accounts \u2192 Create Service Account.',
      'Grant the service account the "Chronicle API Editor" role.',
      'Create a JSON key for the service account and download it.',
      'Copy the client_email and private_key fields from the JSON key file.',
      'Find your Chronicle Customer ID in the SecOps console under Settings.',
      'Select your Chronicle region (US, Europe, or Asia Southeast).',
    ],
    permissions: ['Chronicle API Editor (roles/chronicle.editor)'],
    notes: [
      'The private key must be in PEM format (starts with -----BEGIN RSA PRIVATE KEY-----).',
      'Some older key files use PKCS#8 format (BEGIN PRIVATE KEY) which is also supported.',
      'Your region determines the API endpoint \u2014 check your SecOps console URL.',
    ],
  },
};

// =============================================================================
// Field Visibility Helpers
// =============================================================================

export function isFieldVisible(
  provider: string,
  field: IntegrationFieldDef,
  formValues: Record<string, string | number | boolean>
): boolean {
  if (provider === 'splunk') {
    if (field.key === 'token') return formValues.authMethod === 'token';
    if (field.key === 'username' || field.key === 'password') return formValues.authMethod === 'basic';
  }
  if (provider === 'elastic') {
    if (field.key === 'apiKey') return formValues.authMethod === 'api_key';
    if (field.key === 'username' || field.key === 'password') return formValues.authMethod === 'basic';
  }
  return true;
}

export function getAuthType(
  provider: string,
  formValues: Record<string, string | number | boolean>
): IntegrationAuthType {
  if (provider === 'splunk') {
    return formValues.authMethod === 'basic' ? 'basic' : 'token';
  }
  if (provider === 'elastic') {
    return formValues.authMethod === 'basic' ? 'basic' : 'api_key';
  }
  return PROVIDER_AUTH_TYPE[provider] || 'token';
}

function parseUrl(value: unknown): URL | null {
  try {
    const url = new URL(String(value ?? '').trim());
    return ['https:', 'http:'].includes(url.protocol) ? url : null;
  } catch {
    return null;
  }
}

/** Kibana's own paths, so a URL copied from the browser works. Anything else is a custom base path. */
const KIBANA_PATH = /^(?:\/s\/([^/]+))?(?:\/app(?:\/.*)?)?\/?$/;

/** The space a pasted Kibana URL names, or ''. */
function kibanaUrlSpace(url: URL): string {
  const space = url.pathname.match(KIBANA_PATH)?.[1];
  return space ? decodeURIComponent(space) : '';
}

function elasticConfig(formValues: Record<string, string | number | boolean>): Record<string, unknown> {
  const kibana = parseUrl(formValues.kibanaUrl);
  const search = parseUrl(formValues.elasticsearchUrl);
  if (!kibana) throw new Error('Enter the full Kibana URL, starting with https://');
  const spaceId = String(formValues.spaceId ?? '').trim() || kibanaUrlSpace(kibana);
  const ssl = kibana.protocol === 'https:';
  return {
    host: kibana.hostname,
    port: Number(kibana.port) || (ssl ? 443 : 80),
    ssl,
    ...(search ? { elasticsearchUrl: search.origin } : {}),
    ...(spaceId ? { spaceId } : {}),
  };
}

function elasticUrlError(formValues: Record<string, string | number | boolean>): string | null {
  const text = (key: string) => String(formValues[key] ?? '').trim();
  const kibana = parseUrl(text('kibanaUrl'));
  if (!kibana) return 'Enter the full Kibana URL, starting with https://';
  const search = parseUrl(text('elasticsearchUrl'));
  if (text('elasticsearchUrl') && !search) return 'Enter the full Elasticsearch URL, starting with https://';
  if ([kibana, search].some((url) => url?.username || url?.password)) {
    return 'Remove the username or password from the URL and use the fields below';
  }
  if (/^[^.]+\.es\./.test(kibana.hostname)) {
    return 'The Kibana URL looks like the Elasticsearch endpoint. Copy the Kibana endpoint instead';
  }
  if (search && /^[^.]+\.kb\./.test(search.hostname)) {
    return 'The Elasticsearch URL looks like the Kibana endpoint. Copy the Elasticsearch endpoint instead';
  }
  if (!KIBANA_PATH.test(kibana.pathname)) return 'Kibana behind a custom base path is not supported';
  if (search && search.pathname !== '/') return 'Enter the Elasticsearch URL without a path';
  return null;
}

function elasticSignInError(formValues: Record<string, string | number | boolean>): string | null {
  const text = (key: string) => String(formValues[key] ?? '').trim();
  if (formValues.authMethod === 'basic') {
    return text('username') && text('password') ? null : 'Enter both the username and password';
  }
  if (!text('apiKey')) return 'Enter an API key';
  if (text('apiKey').includes(':')) return 'Use the Encoded format of the API key, not id:api_key';
  return null;
}

/** Why this form cannot be submitted, or null. Only Elastic is checked here today. */
export function validateConnectionForm(
  provider: string,
  formValues: Record<string, string | number | boolean>
): string | null {
  return provider === 'elastic' ? elasticUrlError(formValues) ?? elasticSignInError(formValues) : null;
}

export function buildConfig(
  provider: string,
  formValues: Record<string, string | number | boolean>
): Record<string, unknown> {
  if (provider === 'elastic') return elasticConfig(formValues);
  const fields = PROVIDER_FIELDS[provider] || [];
  const config: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.isConfig && isFieldVisible(provider, field, formValues) && formValues[field.key] !== undefined) {
      config[field.key] = formValues[field.key];
    }
  }
  return config;
}

export function buildCredentials(
  provider: string,
  formValues: Record<string, string | number | boolean>
): Record<string, string> {
  const fields = PROVIDER_FIELDS[provider] || [];
  const creds: Record<string, string> = {};
  for (const field of fields) {
    if (field.isCredential && isFieldVisible(provider, field, formValues) && formValues[field.key]) {
      creds[field.key] = String(formValues[field.key]);
    }
  }
  if (provider === 'elastic' && creds.apiKey) creds.apiKey = creds.apiKey.trim().replace(/^ApiKey\s+/i, '');
  return creds;
}

export function getDefaultFormValues(provider: string): Record<string, string | number | boolean> {
  const fields = PROVIDER_FIELDS[provider] || [];
  const defaults: Record<string, string | number | boolean> = {};
  for (const field of fields) {
    if (field.defaultValue !== undefined) {
      defaults[field.key] = field.defaultValue;
    }
  }
  return defaults;
}

// =============================================================================
// Editing a saved connection
// =============================================================================

function savedConfig(integration: Integration): Record<string, unknown> {
  return (integration.config ?? {}) as unknown as Record<string, unknown>;
}

/** The Kibana URL a saved host, port and ssl stand for. Blank for an old connection saved with only a Cloud ID. */
function savedKibanaUrl(config: Record<string, unknown>): string {
  if (!config.host) return '';
  const ssl = config.ssl !== false;
  // Without a saved port the backend uses 5601 (elasticEndpoint), so show that.
  const port = Number(config.port) || 5601;
  return `${ssl ? 'https' : 'http'}://${config.host}${port === (ssl ? 443 : 80) ? '' : `:${port}`}`;
}

/** The form as saved. Credentials are never prefilled: the browser does not have them. */
export function getEditFormValues(integration: Integration): Record<string, string | number | boolean> {
  const { provider } = integration;
  const config = savedConfig(integration);
  const values = getDefaultFormValues(provider);
  for (const field of PROVIDER_FIELDS[provider] || []) {
    const value = config[field.key];
    if (field.isConfig && (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')) {
      values[field.key] = value;
    }
  }
  if ('authMethod' in values && integration.auth_type === 'basic') values.authMethod = 'basic';
  if (provider === 'elastic') values.kibanaUrl = savedKibanaUrl(config);
  return values;
}

/** The space in a pasted URL, and whether the Space ID field has been edited away from its prefilled value. */
function pastedSpace(
  formValues: Record<string, string | number | boolean>,
  prefilled: Record<string, string | number | boolean>
): { urlSpace: string; spaceId: string; spaceEdited: boolean } {
  const url = parseUrl(formValues.kibanaUrl);
  const spaceId = String(formValues.spaceId ?? '').trim();
  return {
    urlSpace: url ? kibanaUrlSpace(url) : '',
    spaceId,
    spaceEdited: spaceId !== String(prefilled.spaceId ?? '').trim(),
  };
}

/** The complete config to send for a saved connection: the server replaces the stored one with it. */
export function buildEditConfig(
  integration: Integration,
  formValues: Record<string, string | number | boolean>,
  prefilled = getEditFormValues(integration)
): Record<string, unknown> {
  const { provider } = integration;
  const saved = savedConfig(integration);
  const config = buildConfig(provider, formValues);

  if (provider === 'elastic') {
    // A prefilled Space ID must not override the space in a newly pasted URL.
    const { urlSpace, spaceEdited } = pastedSpace(formValues, prefilled);
    if (urlSpace && !spaceEdited) config.spaceId = urlSpace;
    // The URL parser lowercases the host; a different case is not a different address.
    const savedHost = String(saved.host ?? '');
    if (String(config.host).toLowerCase() === savedHost.toLowerCase()) config.host = savedHost;
  }

  // A form default the saved connection never had must not count as a change (it could move the address).
  const initial = getEditFormValues(integration);
  const untouched = provider === 'elastic' && !parseUrl(initial.kibanaUrl) ? {} : buildConfig(provider, initial);
  for (const [key, value] of Object.entries(config)) {
    if (!(key in saved) && untouched[key] === value) delete config[key];
  }

  // Keep saved settings the form has no field for. An Elastic Kibana URL replaces the Cloud ID.
  const formKeys = new Set((PROVIDER_FIELDS[provider] || []).map((field) => field.key));
  for (const key of CONNECTION_CONFIG_KEYS) {
    const replaced = key === 'cloudId' && provider === 'elastic' && !!config.host;
    if (key in saved && !(key in config) && !formKeys.has(key) && !replaced) config[key] = saved[key];
  }
  return config;
}

/** Why this edit cannot be tested or saved, or null. Blank credentials mean "keep the saved ones". */
export function validateConnectionEdit(
  integration: Integration,
  formValues: Record<string, string | number | boolean>,
  prefilled = getEditFormValues(integration)
): string | null {
  const { provider } = integration;
  const text = (key: string) => String(formValues[key] ?? '').trim();
  const visible = (PROVIDER_FIELDS[provider] || []).filter((field) => isFieldVisible(provider, field, formValues));

  if (provider === 'elastic') {
    const urlError = elasticUrlError(formValues);
    if (urlError) return urlError;
    const { urlSpace, spaceId, spaceEdited } = pastedSpace(formValues, prefilled);
    if (urlSpace && spaceId && spaceEdited && spaceId !== urlSpace) {
      return 'The Kibana URL and the Space ID name different spaces. Use one of them.';
    }
  }
  const missing = visible.find((field) => field.isConfig && field.required && !text(field.key));
  if (missing) return `Fill in ${missing.label}.`;

  const credentialFields = visible.filter((field) => field.isCredential);
  const filled = credentialFields.filter((field) => text(field.key)).length;
  if (filled && filled < credentialFields.length) {
    return 'Fill in every credential field, or leave them all blank to keep the saved ones.';
  }
  if (filled) return provider === 'elastic' ? elasticSignInError(formValues) : null;

  const methodChanged = formValues.authMethod !== getEditFormValues(integration).authMethod;
  if (methodChanged || needsCredentials(savedConfig(integration), buildEditConfig(integration, formValues, prefilled))) {
    return 'Enter the credentials again to use a different address or sign-in method.';
  }
  return null;
}
