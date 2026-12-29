import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { DeployDetectionModal } from '../DeployDetectionModal';
import { integrationService } from '@/lib/integrationService';
import { nativeSiemService } from '@/services/nativeSiemService';
import { Status } from '@/types';
import { ThemeProvider } from '@/context/ThemeContext';

function renderModal(props: ReturnType<typeof boundProps>) {
  return render(
    <MemoryRouter>
      <ThemeProvider>
        <DeployDetectionModal {...props} />
      </ThemeProvider>
    </MemoryRouter>,
  );
}

// A tracked rule still routes through pre-flight like any other deploy — it's a LIVE
// production detection, so validating the query before overwriting it matters more here,
// not less. Navigate the same way a user would: wait for the pre-flight step to render, then
// click through to configure, exactly as the "Continue to Configure" soft gate always allows.
async function proceedThroughPreflight() {
  const button = await screen.findByRole('button', { name: /^Continue to Configure$/ });
  fireEvent.click(button);
}

// Fixtures: a detection already bound to a CrowdStrike rule, with a library edit to send.
const preview = {
  // The binding row is selected with `*`, so it carries its connection: the modal re-checks at
  // submit that the comparison it reviewed belongs to the connection still selected.
  binding: { id: 'b1', detection_id: 'd1', integration_id: 'int-1', vendor_rule_id: 'v1', availability: 'present' },
  baseline: { query: 'old' }, local: { query: 'new' }, remote: { query: 'old', enabled: true },
  drift: 'local_changed', remoteHash: 'hash-1', localVersion: 3, writesEnabled: true,
  capabilities: { update: null, enable: null, disable: null, delete: null },
};

// The same rule with the configuration an update writes, for the tests that edit it.
const ruleConfig = {
  search: { outcome: 'detection', lookback: '1h0m' },
  operation: { schedule: { definition: '@every 1h0m' } },
};
const configuredPreview = {
  ...preview,
  local: { ...preview.local, language: 'CQL', severity: 'High', enabled: true, config: ruleConfig },
  remote: { ...preview.remote, severity: 'High', enabled: true, config: ruleConfig },
};

const CROWDSTRIKE_INTEGRATION = {
  id: 'int-1',
  user_id: 'u1',
  provider: 'crowdstrike' as const,
  name: 'CrowdStrike',
  category: 'siem' as const,
  config: {},
  auth_type: 'api_key' as const,
  status: 'connected' as const,
  last_tested_at: null,
  last_test_result: null,
  last_synced_at: null,
  is_default: false,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

function boundProps() {
  const detection = {
    id: 'd1',
    user_id: 'u1',
    version: 1,
    createdDate: '2026-01-01',
    updatedDate: '2026-01-01',
    name: 'Suspicious PowerShell Download',
    description: 'Detects suspicious PowerShell activity',
    author: 'analyst',
    status: Status.Production,
    detectionQuery: 'new',
    queryLanguage: 'CQL',
    siem_observations: [
      {
        id: 'b1',
        integration_id: 'int-1',
        vendor_rule_id: 'v1',
        binding_status: 'active',
        availability: 'present',
        observed_enabled: true,
        last_seen_at: '2026-01-01T00:00:00Z',
      },
    ],
  } as any;

  return {
    detection,
    onClose: vi.fn(),
    userRole: 'admin',
  };
}

describe('DeployDetectionModal for a rule already tracked in a SIEM', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(integrationService, 'listIntegrations').mockResolvedValue([CROWDSTRIKE_INTEGRATION] as never);
    vi.spyOn(nativeSiemService, 'preview').mockResolvedValue(preview as never);
  });

  it('shows the production comparison instead of a create-or-update choice', async () => {
    renderModal(boundProps());
    await proceedThroughPreflight();
    expect(await screen.findByText(/already exists in CrowdStrike/i)).toBeTruthy();
    expect(screen.queryByRole('radio', { name: /create a new rule/i })).toBeNull();
  });

  it('submits the hash it showed the user', async () => {
    const deploy = vi.spyOn(integrationService, 'deployDetection').mockResolvedValue({} as never);
    renderModal(boundProps());
    await proceedThroughPreflight();
    fireEvent.click(await screen.findByRole('button', { name: /^Update in CrowdStrike/ }));
    await waitFor(() => expect(deploy).toHaveBeenCalled());
    expect(deploy.mock.calls[0][0]).toMatchObject({ expectedHash: 'hash-1', expectedVersion: 3 });
  });

  // The server refuses with this sentence anyway; showing it up front is the point of capabilities.
  it('disables the action and states the reason when the write is gated', async () => {
    vi.spyOn(nativeSiemService, 'preview').mockResolvedValue({
      ...preview, writesEnabled: false,
      capabilities: { update: 'Sending changes to CrowdStrike is not enabled for this installation.',
                      enable: null, disable: null, delete: null },
    } as never);
    renderModal(boundProps());
    await proceedThroughPreflight();
    const button = await screen.findByRole('button', { name: /^Update in CrowdStrike/ });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/not enabled for this installation/)).toBeTruthy();
  });

  // SQL refuses a Draft at the moment of writing ("Review this detection before deploying").
  // Skipping the validation screen for a tracked rule only moved that refusal to after the user
  // pressed Update, with the reason buried in a non-2xx response.
  it('keeps a Draft on the validation screen instead of offering it an Update button', async () => {
    const props = boundProps();
    props.detection.status = Status.Draft;
    renderModal(props);
    expect(await screen.findByText(/must be in Production, Testing, or Review status/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Update in CrowdStrike/ })).toBeNull();
  });

  // Without the comparison there is no reviewed revision to send, so the ordinary form can only
  // end in a server refusal. The one action that helps is loading the comparison again.
  it('fails closed and offers a retry when the comparison cannot be loaded', async () => {
    vi.spyOn(nativeSiemService, 'preview').mockRejectedValue(new Error('Comparison unavailable'));
    renderModal(boundProps());
    expect(await screen.findByText('Comparison unavailable')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Retry comparison/ })).toBeTruthy();
    const advance = screen.getByRole('button', { name: /^Continue$/ }) as HTMLButtonElement;
    expect(advance.disabled).toBe(true);
  });

  // The binding names WHICH query is deployed. Re-picking the first compatible query here meant
  // the preview, the validation and the write could each concern a different one.
  it('deploys the query the binding selected, not the first compatible one', async () => {
    const props = boundProps();
    props.detection.queries = [
      { id: 'q1', language: 'CQL', query: 'first-query' },
      { id: 'q2', language: 'CQL', query: 'bound-second-query' },
    ];
    vi.spyOn(nativeSiemService, 'preview').mockResolvedValue({
      ...preview,
      local: { ...preview.local, query: 'bound-second-query', language: 'CQL', name: 'Saved library name' },
    } as never);
    const deploy = vi.spyOn(integrationService, 'deployDetection').mockResolvedValue({} as never);
    renderModal(props);
    await proceedThroughPreflight();
    fireEvent.click(await screen.findByRole('button', { name: /^Update in CrowdStrike/ }));
    await waitFor(() => expect(deploy).toHaveBeenCalled());
    expect(deploy.mock.calls[0][0]).toMatchObject({ query: 'bound-second-query', queryLanguage: 'CQL' });
  });

  // The native writer derives name and description from the saved detection, so an edit typed
  // into this form would be shown to the user and then dropped.
  it('shows the saved name read-only and submits it rather than a local edit', async () => {
    vi.spyOn(nativeSiemService, 'preview').mockResolvedValue({
      ...preview,
      local: { ...preview.local, name: 'Saved library name', description: 'Saved description' },
    } as never);
    const deploy = vi.spyOn(integrationService, 'deployDetection').mockResolvedValue({} as never);
    renderModal(boundProps());
    await proceedThroughPreflight();
    const name = await screen.findByDisplayValue('Saved library name') as HTMLInputElement;
    expect(name.readOnly).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /^Update in CrowdStrike/ }));
    await waitFor(() => expect(deploy).toHaveBeenCalled());
    expect((deploy.mock.calls[0][0] as { ruleConfig: Record<string, unknown> }).ruleConfig)
      .toMatchObject({ name: 'Saved library name', description: 'Saved description' });
  });

  // Re-deploying is not only a query change. The server writes the SAVED library content and SQL
  // refuses a deploy whose version does not match it, so a settings edit has to be saved first and
  // the write has to use the revision that save produced.
  it('saves a settings change to the library, then deploys that revision', async () => {
    const save = vi.spyOn(nativeSiemService, 'save').mockResolvedValue({} as never);
    vi.spyOn(nativeSiemService, 'preview')
      .mockResolvedValueOnce(configuredPreview as never)
      .mockResolvedValueOnce({ ...configuredPreview, localVersion: 4 } as never);
    const deploy = vi.spyOn(integrationService, 'deployDetection').mockResolvedValue({} as never);
    renderModal(boundProps());
    await proceedThroughPreflight();

    fireEvent.change(await screen.findByDisplayValue('1h0m'), { target: { value: '24h0m' } });
    fireEvent.click(screen.getByRole('button', { name: /^Update in CrowdStrike/ }));

    await waitFor(() => expect(deploy).toHaveBeenCalled());
    expect(save.mock.calls[0][1]).toMatchObject({ lookback: '24h0m', schedule: '@every 1h0m', severity: 'High' });
    expect(deploy.mock.calls[0][0]).toMatchObject({ expectedVersion: 4, expectedHash: 'hash-1' });
  });

  // An uncertain write may have reached the SIEM, so the page behind the dialog has to read again.
  it('reports an uncertain deploy and keeps the dialog open with its error', async () => {
    const message = 'Vendor write outcome unknown: request timed out';
    vi.spyOn(integrationService, 'deployDetection').mockRejectedValue(new Error(message));
    const props = { ...boundProps(), onDeployed: vi.fn(), onDeployFailed: vi.fn() };
    renderModal(props);
    await proceedThroughPreflight();
    fireEvent.click(await screen.findByRole('button', { name: /^Update in CrowdStrike/ }));

    expect(await screen.findByText(message)).toBeTruthy();
    expect(props.onDeployFailed).toHaveBeenCalledTimes(1);
    expect(props.onDeployed).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  // Saving touches nothing in production, so the comparison the user approved may have gone stale
  // in the meantime. Writing then would overwrite a version nobody looked at.
  it('does not write when production moved while the settings were being edited', async () => {
    vi.spyOn(nativeSiemService, 'save').mockResolvedValue({} as never);
    vi.spyOn(nativeSiemService, 'preview')
      .mockResolvedValueOnce(configuredPreview as never)
      .mockResolvedValueOnce({ ...configuredPreview, remoteHash: 'hash-2' } as never);
    const deploy = vi.spyOn(integrationService, 'deployDetection').mockResolvedValue({} as never);
    renderModal(boundProps());
    await proceedThroughPreflight();

    fireEvent.change(await screen.findByDisplayValue('1h0m'), { target: { value: '24h0m' } });
    fireEvent.click(screen.getByRole('button', { name: /^Update in CrowdStrike/ }));

    expect(await screen.findByText('Stopped to protect a newer change')).toBeTruthy();
    expect(screen.getByText(/Your changes are saved in the library/)).toBeTruthy();
    expect(deploy).not.toHaveBeenCalled();

    // The review offers "Replace library copy", after which the sentence would be false.
    const run = { id: 'r1', status: 'complete' } as never;
    vi.spyOn(nativeSiemService, 'refreshTracked').mockResolvedValue(run);
    vi.spyOn(nativeSiemService, 'latestRun').mockResolvedValue(run);
    vi.spyOn(nativeSiemService, 'revisions').mockResolvedValue([]);
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole('button', { name: /^Fetch and review$/ }));
    await act(() => vi.advanceTimersByTimeAsync(2000));
    vi.useRealTimers();
    expect(screen.getByRole('button', { name: /^Continue to deploy$/ })).toBeTruthy();
    expect(screen.queryByText(/Your changes are saved in the library/)).toBeNull();
  });
});

describe('DeployDetectionModal when an update is refused because the SIEM rule changed', () => {
  const REFUSED = 'Production changed since review; fetch and review again';
  const STOPPED = 'Someone changed this rule in CrowdStrike after you reviewed it. Nothing was overwritten.';
  const COULD_NOT = 'Could not finish checking CrowdStrike. Try again in a moment.';
  const run = (status: string) => ({
    id: 'r1', status, created_at: '2026-01-01T00:00:00Z', phase: 'hydration', completed_at: null,
    heartbeat_at: null, error_message: null,
  });
  const fetchButton = () => screen.getByRole('button', { name: /^Fetch and review$/ }) as HTMLButtonElement;
  const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(integrationService, 'listIntegrations').mockResolvedValue([CROWDSTRIKE_INTEGRATION] as never);
    vi.spyOn(integrationService, 'deployDetection').mockRejectedValue(new Error(REFUSED));
    vi.spyOn(nativeSiemService, 'preview').mockResolvedValue({
      ...preview,
      binding: { ...preview.binding, last_seen_at: '2026-01-01T00:00:00Z' },
      local: { ...preview.local, name: 'Rule', severity: 'High', enabled: true },
      remote: { ...preview.remote, name: 'Rule', severity: 'High' },
    } as never);
    vi.spyOn(nativeSiemService, 'revisions').mockResolvedValue([]);
    vi.spyOn(nativeSiemService, 'refreshTracked').mockResolvedValue(run('queued') as never);
    vi.spyOn(nativeSiemService, 'latestRun').mockResolvedValue(run('complete') as never);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Deploys, is refused, and only then fakes the clock: findBy queries need the real one. */
  async function refused(props = { ...boundProps(), onDeployFailed: vi.fn() }) {
    const view = renderModal(props);
    await proceedThroughPreflight();
    fireEvent.click(await screen.findByRole('button', { name: /^Update in CrowdStrike/ }));
    await screen.findByText('Stopped to protect a newer change');
    vi.useFakeTimers();
    return { props, view };
  }

  it('says nothing was overwritten and offers the way forward instead of a failure', async () => {
    const { props } = await refused();
    expect(screen.getByText(STOPPED)).toBeTruthy();
    expect(fetchButton().disabled).toBe(false);
    expect(screen.queryByText('Deployment Failed')).toBeNull();
    expect(screen.queryByRole('button', { name: /Try Again/ })).toBeNull();
    expect(screen.queryByText(/Your changes are saved/)).toBeNull();
    expect(props.onDeployFailed).toHaveBeenCalledTimes(1);
    expect(nativeSiemService.refreshTracked).not.toHaveBeenCalled();
  });

  it('checks the SIEM, shows the comparison, and continues with a freshly loaded revision', async () => {
    const { props } = await refused();
    fireEvent.click(fetchButton());
    await tick(0);
    expect(fetchButton().disabled).toBe(true);
    expect(screen.queryByText('In your library')).toBeNull();
    await tick(2000);
    expect(screen.getByText('In your library')).toBeTruthy();
    expect(nativeSiemService.refreshTracked).toHaveBeenCalledTimes(1);
    expect(nativeSiemService.refreshTracked).toHaveBeenCalledWith('int-1');
    expect(props.onDeployFailed).toHaveBeenCalledTimes(2);
    expect(integrationService.deployDetection).toHaveBeenCalledTimes(1);

    vi.mocked(nativeSiemService.preview).mockResolvedValue({ ...preview, remoteHash: 'hash-9', localVersion: 7 } as never);
    fireEvent.click(screen.getByRole('button', { name: /^Continue to deploy$/ }));
    await tick(0);
    vi.useRealTimers();
    await proceedThroughPreflight();
    expect(integrationService.deployDetection).toHaveBeenCalledTimes(1);
    fireEvent.click(await screen.findByRole('button', { name: /^Update in CrowdStrike/ }));
    await waitFor(() => expect(integrationService.deployDetection).toHaveBeenCalledTimes(2));
    expect(vi.mocked(integrationService.deployDetection).mock.calls[1][0])
      .toMatchObject({ expectedHash: 'hash-9', expectedVersion: 7 });
  });

  it('tells the page when the library copy is changed inside the comparison', async () => {
    vi.spyOn(nativeSiemService, 'accept').mockResolvedValue({} as never);
    const { props } = await refused();
    fireEvent.click(fetchButton());
    await tick(2000);
    fireEvent.click(screen.getByRole('button', { name: /Replace library copy with CrowdStrike Falcon version/ }));
    fireEvent.click(screen.getByRole('button', { name: /^Confirm$/ }));
    await tick(0);
    expect(nativeSiemService.accept).toHaveBeenCalledTimes(1);
    expect(props.onDeployFailed).toHaveBeenCalledTimes(3);
  });

  it.each(['failed', 'running'])('reports a check that is %s after 60 seconds and can be tried again', async (status) => {
    vi.mocked(nativeSiemService.latestRun).mockResolvedValue(run(status) as never);
    await refused();
    fireEvent.click(fetchButton());
    await tick(60000);
    expect(screen.getByText(COULD_NOT)).toBeTruthy();
    expect(fetchButton().disabled).toBe(false);
    expect(screen.queryByText('In your library')).toBeNull();
  });

  it('shows why the check could not be started', async () => {
    vi.mocked(nativeSiemService.refreshTracked).mockRejectedValue(new Error('Native import permission denied'));
    await refused();
    fireEvent.click(fetchButton());
    await tick(0);
    expect(screen.getByText('Native import permission denied')).toBeTruthy();
    expect(fetchButton().disabled).toBe(false);
  });

  it('stops waiting when the dialog is closed', async () => {
    vi.mocked(nativeSiemService.latestRun).mockResolvedValue(run('running') as never);
    const { view } = await refused();
    fireEvent.click(fetchButton());
    await tick(2000);
    view.unmount();
    vi.mocked(nativeSiemService.latestRun).mockClear();
    await tick(10000);
    expect(nativeSiemService.latestRun).not.toHaveBeenCalled();
  });

  it('stops waiting when the user goes back to choose a connection', async () => {
    vi.mocked(nativeSiemService.latestRun).mockResolvedValue(run('running') as never);
    await refused();
    fireEvent.click(fetchButton());
    await tick(2000);
    fireEvent.click(screen.getByRole('button', { name: /^CrowdStrike$/ }));
    expect(screen.getByText(/Choose where to deploy/)).toBeTruthy();
    vi.mocked(nativeSiemService.latestRun).mockClear();
    await tick(10000);
    expect(nativeSiemService.latestRun).not.toHaveBeenCalled();
  });

  it('keeps the ordinary failure for any other refusal', async () => {
    vi.mocked(integrationService.deployDetection).mockRejectedValue(new Error('Review is stale; refresh the diff'));
    renderModal(boundProps());
    await proceedThroughPreflight();
    fireEvent.click(await screen.findByRole('button', { name: /^Update in CrowdStrike/ }));
    expect(await screen.findByText('Deployment Failed')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Try Again/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Fetch and review$/ })).toBeNull();
  });
});

// The regression that would hurt most: a future change that started attaching
// expectedHash/expectedVersion unconditionally would silently break every one of the five
// providers that can never have a binding (Splunk, Sentinel, Defender XDR, Elastic,
// Chronicle) — none of the bound-rule tests above would notice, since they all pass a binding.
const SPLUNK_INTEGRATION = {
  id: 'int-2',
  user_id: 'u1',
  provider: 'splunk' as const,
  name: 'Splunk Prod',
  category: 'siem' as const,
  config: {},
  auth_type: 'api_key' as const,
  status: 'connected' as const,
  last_tested_at: null,
  last_test_result: null,
  last_synced_at: null,
  is_default: false,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

function unboundProps() {
  const detection = {
    id: 'd2',
    user_id: 'u1',
    version: 1,
    createdDate: '2026-01-01',
    updatedDate: '2026-01-01',
    name: 'Suspicious PowerShell Download',
    description: 'Detects suspicious PowerShell activity',
    author: 'analyst',
    status: Status.Production,
    detectionQuery: 'index=main sourcetype=powershell',
    queryLanguage: 'SPL',
    siem_observations: [],
  } as any;

  return {
    detection,
    onClose: vi.fn(),
    userRole: 'admin',
  };
}

describe('DeployDetectionModal for a detection with no SIEM binding', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(integrationService, 'listIntegrations').mockResolvedValue([SPLUNK_INTEGRATION] as never);
    vi.spyOn(integrationService, 'getDeploymentHistory').mockResolvedValue([
      { id: 'dep-1', action: 'create', status: 'success', vendor_rule_id: 'splunk-rule-1', created_at: '2026-01-01T00:00:00Z' },
    ] as never);
  });

  it('sends no expectedHash/expectedVersion, and keeps the create-vs-update radio and config form', async () => {
    const deploy = vi.spyOn(integrationService, 'deployDetection').mockResolvedValue({} as never);
    renderModal(unboundProps());

    fireEvent.click(await screen.findByRole('button', { name: /Splunk Prod/ }));

    // The create-vs-update radio (existingDeployment path) is intact, not replaced by the
    // production-comparison panel — there is no binding, so nothing to compare against.
    expect(await screen.findByText(/Previously Deployed/i)).toBeTruthy();
    expect(screen.getByRole('radio', { name: /Update existing rule/i })).toBeTruthy();
    expect(screen.getByRole('radio', { name: /Create new rule/i })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^Continue$/ }));

    // ProviderRuleConfigForm renders (the comparison panel does not) — Splunk's own config
    // fields, e.g. the security domain selector, are the giveaway that this is the unbound form.
    expect(await screen.findByText(/Security Domain/i)).toBeTruthy();
    expect(screen.queryByText(/already exists in/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /^Update$/ }));

    await waitFor(() => expect(deploy).toHaveBeenCalled());
    const call = deploy.mock.calls[0][0] as Record<string, unknown>;
    expect('expectedHash' in call).toBe(false);
    expect('expectedVersion' in call).toBe(false);
    expect(call.vendorRuleId).toBe('splunk-rule-1');
  });

  // There is no linked rule to fetch, so the same words must not offer to.
  it('keeps the ordinary failure for an untracked rule', async () => {
    vi.spyOn(integrationService, 'deployDetection')
      .mockRejectedValue(new Error('Production changed since review; fetch and review again'));
    renderModal(unboundProps());
    fireEvent.click(await screen.findByRole('button', { name: /Splunk Prod/ }));
    fireEvent.click(await screen.findByRole('button', { name: /^Continue$/ }));
    fireEvent.click(await screen.findByRole('button', { name: /^Update$/ }));
    expect(await screen.findByText('Deployment Failed')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Try Again/ })).toBeTruthy();
    expect(screen.queryByText('Stopped to protect a newer change')).toBeNull();
  });
});

describe('a Sentinel rule that is updated', () => {
  it('is not switched off, and another SIEM is one click away', async () => {
    vi.restoreAllMocks();
    vi.spyOn(integrationService, 'listIntegrations').mockResolvedValue([
      { ...SPLUNK_INTEGRATION, id: 'sentinel-1', provider: 'sentinel', name: 'Sentinel Production' }, SPLUNK_INTEGRATION,
    ] as never);
    vi.spyOn(integrationService, 'getDeploymentHistory').mockResolvedValue([
      { id: 'old', action: 'create', status: 'success', vendor_rule_id: 'rule-1', created_at: '2026-09-18T00:00:00Z' },
    ] as never);
    const deploy = vi.spyOn(integrationService, 'deployDetection').mockResolvedValue({ action: 'update', status: 'success' } as never);
    const props = unboundProps();
    props.detection.queryLanguage = 'KQL';
    props.detection.detectionQuery = 'SecurityEvent';
    renderModal(props);
    const toForm = async () => {
      fireEvent.click(await screen.findByRole('button', { name: /Sentinel Production/ }));
      await screen.findByRole('radio', { name: /Update existing rule/i });
      fireEvent.click(screen.getByRole('button', { name: /^Continue$/ }));
      await proceedThroughPreflight();
      return screen.findByRole('button', { name: /^Update$/ });
    };
    await toForm();
    fireEvent.click(screen.getByRole('button', { name: 'Change SIEM' }));
    expect(await screen.findByText(/Choose where to deploy/)).toBeTruthy();
    fireEvent.click(await toForm());
    await waitFor(() => expect(deploy).toHaveBeenCalledTimes(1));
    expect(deploy.mock.calls[0][0]).toMatchObject({ vendorRuleId: 'rule-1', ruleConfig: { action: 'update' } });
    expect(deploy.mock.calls[0][0].ruleConfig).not.toHaveProperty('enabled');
  });
});

describe('Defender single-rule deployment intent', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(integrationService, 'listIntegrations').mockResolvedValue([
      { ...SPLUNK_INTEGRATION, provider: 'defender_xdr', name: 'Defender Production' },
    ] as never);
    vi.spyOn(integrationService, 'getDeploymentHistory').mockResolvedValue([
      { id: 'old', action: 'create', status: 'success', vendor_rule_id: '458', created_at: '2026-09-18T00:00:00Z' },
    ] as never);
  });

  it('recovers an accepted but unverified rule by its existing ID and shows pending verification', async () => {
    vi.spyOn(integrationService, 'getDeploymentHistory').mockResolvedValue([{
      id: 'failed-create', action: 'create', status: 'failed', vendor_rule_id: 'optimus-existing',
      response: { optimusVerification: { status: 'unverified' } },
      rule_config: { frequency: '3H', enabled: false },
    }] as never);
    const deploy = vi.spyOn(integrationService, 'deployDetection').mockResolvedValue({
      action: 'update', status: 'success', vendor_rule_id: 'optimus-existing',
      response: { optimusVerification: { status: 'pending', message: 'Waiting for the Defender inventory.' } },
    } as never);
    const props = unboundProps();
    props.detection.queryLanguage = 'KQL';
    props.detection.detectionQuery = 'DeviceEvents';
    renderModal(props);
    fireEvent.click(await screen.findByRole('button', { name: /Defender Production/ }));
    const update = await screen.findByRole('radio', { name: /Update existing rule/i });
    expect((update as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/ }));
    await proceedThroughPreflight();
    fireEvent.click(await screen.findByRole('button', { name: /^Update$/ }));
    await screen.findByText('Accepted — verification pending');
    expect(screen.getByText('Waiting for the Defender inventory.')).toBeTruthy();
    expect(screen.queryByText('Rule Updated Successfully')).toBeNull();
    expect(deploy.mock.calls[0][0]).toMatchObject({
      vendorRuleId: 'optimus-existing', ruleConfig: { action: 'update', frequency: '3H' },
    });
    // The rule may have been switched on since it was created.
    expect(deploy.mock.calls[0][0].ruleConfig).not.toHaveProperty('enabled');
  });

  const openDefender = async (query: string) => {
    const props = unboundProps();
    props.detection.queryLanguage = 'KQL';
    props.detection.detectionQuery = query;
    renderModal(props);
    fireEvent.click(await screen.findByRole('button', { name: /Defender Production/ }));
    return screen.findByTestId('defender-readiness');
  };

  it.each([
    ['DeviceEvents', 'ready'],
    ['DeviceEvents | project Timestamp, DeviceName', 'improve'],
    ['DeviceEvents | summarize count() by FileName', 'not_ready'],
    ['MyFunction()', 'unknown'],
  ])('says on Validate whether %s is ready as a detection', async (query, readiness) => {
    const card = await openDefender(query);
    expect(card.getAttribute('data-readiness')).toBe(readiness);
    expect(screen.queryByText(/^Ready to deploy to/)).toBeNull();
    expect((screen.getByRole('button', { name: /^Continue$/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it.each([
    ['DeviceEvents | join DeviceInfo on DeviceId', true],
    ['DeviceEvents', false],
  ])('warns when %s is set to run continuously but cannot', async (query, warned) => {
    vi.spyOn(integrationService, 'getDeploymentHistory').mockResolvedValue([{
      id: 'old', action: 'create', status: 'success', vendor_rule_id: '458', created_at: '2026-09-18T00:00:00Z',
      rule_config: { frequency: '0' },
    }] as never);
    await openDefender(query);
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/ }));
    await proceedThroughPreflight();
    await screen.findByRole('button', { name: /^Update$/ });
    expect(!!screen.queryByText('This query cannot run as a Continuous (NRT) rule')).toBe(warned);
  });

  it.each(['create', 'update'])('uses Defender labels and submits only the selected %s operation', async action => {
    const deploy = vi.spyOn(integrationService, 'deployDetection').mockResolvedValue({ action, status: 'success' } as never);
    const props = unboundProps();
    props.detection.queryLanguage = 'KQL';
    props.detection.detectionQuery = 'DeviceEvents';
    renderModal(props);
    fireEvent.click(await screen.findByRole('button', { name: /Defender Production/ }));
    await screen.findByRole('radio', { name: /Create new rule/i });
    expect(screen.queryByText(/Splunk/)).toBeNull();
    expect(screen.getByText(/Creates a separate rule in Defender Production/)).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: action === 'create' ? /Create new rule/i : /Update existing rule/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/ }));
    await proceedThroughPreflight();
    fireEvent.click(await screen.findByRole('button', { name: action === 'create' ? /^Deploy$/ : /^Update$/ }));
    await waitFor(() => expect(deploy).toHaveBeenCalledTimes(1));
    expect(deploy.mock.calls[0][0]).toMatchObject({ ruleConfig: { action } });
    // A new rule starts disabled; an update leaves the running state alone.
    expect((deploy.mock.calls[0][0].ruleConfig as Record<string, unknown>).enabled).toBe(action === 'create' ? false : undefined);
    expect(deploy.mock.calls[0][0].vendorRuleId).toBe(action === 'update' ? '458' : undefined);
  });
});
