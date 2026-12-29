import React from 'react';
import '@testing-library/jest-dom/vitest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({ insert: vi.fn(), integrations: [] as unknown[] }));
vi.mock('../../../lib/supabaseClient', () => ({
  supabase: {
    from: (table: string) => {
      if (table === 'user_notifications') return { insert: mocks.insert };
      const query = {
        select: () => query,
        eq: () => query,
        order: async () => ({ data: mocks.integrations, error: null }),
      };
      return query;
    },
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
  },
}));
vi.mock('../../../lib/detectionHydration', () => ({ hydrateDetections: async (rows: unknown) => rows }));
vi.mock('../IntegrationLogo', () => ({ IntegrationLogo: () => null }));

// Loaded once up front, so the cold load is not timed against the first case's hook.
import '../BulkDeployModal';
import type { Detection } from '../../../types';

const LANGUAGES: Record<string, string> = {
  sentinel: 'KQL', defender_xdr: 'KQL', splunk: 'SPL', crowdstrike: 'CQL', elastic: 'EQL', chronicle: 'YARA-L',
};

const rule = (id: string, language: string, extra: Partial<Detection> = {}) => ({
  id, name: id, library_type: 'production', status: 'Production', detectionQuery: 'x', queryLanguage: language,
  ...extra,
} as Detection);

const connectSiems = (...providers: string[]) => {
  mocks.integrations = providers.map(provider => ({ id: `i-${provider}`, name: `My ${provider}`, provider }));
};

const deploySpy = () => vi.spyOn(integrationService, 'deployDetection')
  .mockResolvedValue({ vendor_rule_id: 'v1' } as never);

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const pick = async (provider: string) => fireEvent.click(
  await screen.findByRole('button', { name: new RegExp(`My ${provider}`) }),
);
const open = async (provider: string, detections: Detection[]) => {
  connectSiems(provider);
  render(<BulkDeployModal detections={detections} onClose={vi.fn()} />);
  await pick(provider);
};
const configure = async (provider: string, detections: Detection[]) => {
  await open(provider, detections);
  click('Next: Configure');
};
const deploy = () => click(/^Deploy \d+ Detection/);
const notification = async () => {
  await waitFor(() => expect(mocks.insert).toHaveBeenCalled());
  return mocks.insert.mock.calls.at(-1)![0];
};

// The record of running and finished deployments lives as long as the page, so each case loads afresh.
let BulkDeployModal: typeof import('../BulkDeployModal').BulkDeployModal;
let bulkDeploy: typeof import('../../../services/bulkDeployService').bulkDeploy;
let integrationService: typeof import('../../../lib/integrationService').integrationService;

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.resetModules();
  ({ BulkDeployModal } = await import('../BulkDeployModal'));
  ({ bulkDeploy } = await import('../../../services/bulkDeployService'));
  ({ integrationService } = await import('../../../lib/integrationService'));
  mocks.insert.mockReset().mockResolvedValue({ error: null });
});

describe('BulkDeployModal settings step', () => {
  it('puts Configure between Validate and Deploy, using each detection’s own values', async () => {
    const spy = deploySpy();
    await configure('sentinel', [rule('a', 'KQL', { severity: 'Low' } as Partial<Detection>)]);
    const labels = screen.getAllByText(/^(Select|Validate|Configure|Deploy|Results)$/).map(node => node.textContent);
    expect(labels).toEqual(['Select', 'Validate', 'Configure', 'Deploy', 'Results']);
    expect(screen.getByText("Use each detection's severity")).toBeInTheDocument();
    expect(spy).not.toHaveBeenCalled();
    deploy();
    await screen.findByText('1 deployed');
    expect(spy.mock.calls[0][0].ruleConfig).toMatchObject({ severity: 'Low', enabled: false, queryFrequency: 'PT1H' });
  });

  it('takes the Defender category from each detection', async () => {
    const spy = deploySpy();
    await configure('defender_xdr', [rule('a', 'KQL', { mitreTactics: ['Persistence'] } as Partial<Detection>)]);
    expect(screen.getByText("From each detection's MITRE tactics")).toBeInTheDocument();
    deploy();
    await screen.findByText('1 deployed');
    expect(spy.mock.calls[0][0].ruleConfig).toMatchObject({ category: 'Persistence', severity: 'medium', enabled: false });
  });

  it.each([
    ['sentinel', 'Rules will be created disabled.'],
    ['elastic', 'Rules will be created disabled.'],
    ['crowdstrike', 'Rules will be created disabled.'],
    ['chronicle', 'Rules will be created disabled.'],
    ['splunk', 'Rules will be created enabled and start running.'],
    ['defender_xdr', 'Rules will be created disabled.'],
  ])('says whether %s rules will be enabled', async (provider, text) => {
    await configure(provider, [rule('a', LANGUAGES[provider])]);
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it.each(['sentinel', 'elastic', 'defender_xdr'])('follows the %s enable setting', async (provider) => {
    await configure(provider, [rule('a', LANGUAGES[provider])]);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Enable rule immediately after deployment' }));
    expect(screen.getByText('Rules will be created enabled and start running.')).toBeInTheDocument();
  });

  it.each([
    ['sentinel', true],
    ['defender_xdr', true],
    ['crowdstrike', true],
    ['splunk', false],
    ['elastic', false],
    ['chronicle', false],
  ])('only mentions choosing a severity where %s has that setting', async (provider, hasSeverity) => {
    await configure(provider, [rule('a', LANGUAGES[provider])]);
    const own = 'Each rule keeps its own name and query.';
    const severity = ' Severity comes from each detection unless you choose one here.';
    expect(screen.getByText(hasSeverity ? own + severity : own)).toBeInTheDocument();
  });

  it('keeps settings from one SIEM away from another', async () => {
    const spy = deploySpy();
    connectSiems('sentinel', 'splunk');
    render(<BulkDeployModal detections={[rule('a', 'KQL', { queries: [{ language: 'SPL', query: 's' }] } as never)]}
      onClose={vi.fn()} />);
    await pick('sentinel');
    click('Next: Configure');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Enable rule immediately after deployment' }));
    click('Back');
    click('Back');
    await pick('splunk');
    click('Next: Configure');
    deploy();
    await screen.findByText('1 deployed');
    const config = spy.mock.calls[0][0].ruleConfig;
    expect(config).toMatchObject({ cronSchedule: '*/5 * * * *' });
    expect(config).not.toHaveProperty('enabled');
    expect(config).not.toHaveProperty('queryFrequency');
  });
});

describe('BulkDeployModal results', () => {
  const three = [rule('a', 'KQL'), rule('b', 'KQL'), rule('c', 'KQL')];

  it('names what was skipped and why, without claiming full success', async () => {
    deploySpy();
    await configure('sentinel', [...three, rule('old draft', 'KQL', { status: 'Draft' } as Partial<Detection>)]);
    deploy();
    expect(await screen.findByText('3 deployed, 1 skipped')).toBeInTheDocument();
    expect(screen.getByText('old draft')).toBeInTheDocument();
    expect(screen.getByText('Status Draft: requires Production, Testing or Review')).toBeInTheDocument();
    expect(screen.queryByText('All detections deployed successfully!')).not.toBeInTheDocument();
    expect(screen.queryByTestId('bulk-deploy-success')).not.toBeInTheDocument();
    expect((await notification()).message).toBe('1 skipped');
  });

  it('gives the same skip reasons in Validate as in Results', async () => {
    await open('sentinel', [
      rule('lab', 'KQL', { library_type: 'development' } as Partial<Detection>),
      rule('wrong language', 'SPL'),
      rule('tracked', 'KQL', {
        siem_observations: [{ binding_status: 'active', integration_id: 'i-sentinel' }],
      } as Partial<Detection>),
    ]);
    expect(screen.getByText(/Promote to the Production library first/)).toBeInTheDocument();
    expect(screen.getByText(/No non-empty KQL query/)).toBeInTheDocument();
    expect(screen.getByText(/Already tracked: use Deploy on this rule to review its update/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next: Configure' })).toBeDisabled();
  });

  it('reports a clean run as a success', async () => {
    deploySpy();
    await configure('sentinel', three);
    deploy();
    expect(await screen.findByText('3 deployed')).toBeInTheDocument();
    expect(screen.getByTestId('bulk-deploy-success')).toBeInTheDocument();
    expect((await notification()).message).toBe('All succeeded');
  });

  it('never styles a run with nothing deployed as a success', async () => {
    vi.spyOn(integrationService, 'deployDetection').mockRejectedValue(new Error('Vendor said no'));
    await configure('sentinel', [rule('a', 'KQL')]);
    deploy();
    expect(await screen.findByText('0 deployed, 1 failed')).toBeInTheDocument();
    expect(screen.queryByTestId('bulk-deploy-success')).not.toBeInTheDocument();
  });

  it('keeps the settings and the skipped list when retrying failures', async () => {
    const spy = deploySpy().mockRejectedValueOnce(new Error('Vendor said no'));
    await configure('sentinel', [rule('a', 'KQL'), rule('b', 'KQL'), rule('splunk only', 'SPL')]);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Enable rule immediately after deployment' }));
    deploy();
    expect(await screen.findByText('1 deployed, 1 skipped, 1 failed')).toBeInTheDocument();
    expect((await notification()).message).toBe('1 failed, 1 skipped');
    click(/Retry Failed/);
    expect(screen.getByText(/splunk only/)).toBeInTheDocument();
    click('Next: Configure');
    deploy();
    expect(await screen.findByText('2 deployed, 1 skipped')).toBeInTheDocument();
    expect(screen.getByText('splunk only')).toBeInTheDocument();
    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy.mock.calls[2][0]).toMatchObject({ detectionId: 'a', ruleConfig: { enabled: true } });
  });

  it('keeps counting earlier successes through repeated retries', async () => {
    deploySpy()
      .mockRejectedValueOnce(new Error('Vendor said no'))
      .mockResolvedValueOnce({ vendor_rule_id: 'v1' } as never)
      .mockRejectedValueOnce(new Error('Still no'));
    await configure('sentinel', [rule('a', 'KQL'), rule('b', 'KQL')]);
    deploy();
    expect(await screen.findByText('1 deployed, 1 failed')).toBeInTheDocument();
    click(/Retry Failed/);
    click('Next: Configure');
    deploy();
    expect(await screen.findByText('Still no')).toBeInTheDocument();
    expect(screen.getByText('1 deployed, 1 failed')).toBeInTheDocument();
    click(/Retry Failed/);
    click('Next: Configure');
    deploy();
    expect(await screen.findByText('2 deployed')).toBeInTheDocument();
    expect(screen.getByTestId('bulk-deploy-success')).toBeInTheDocument();
  });

  it('does not deploy the same rule to the same SIEM twice, but offers it to another', async () => {
    const spy = deploySpy()
      .mockResolvedValueOnce({ vendor_rule_id: 'v1' } as never)
      .mockRejectedValueOnce(new Error('Vendor said no'));
    connectSiems('sentinel', 'defender_xdr');
    render(<BulkDeployModal detections={[rule('a', 'KQL'), rule('b', 'KQL')]} onClose={vi.fn()} />);
    await pick('sentinel');
    click('Next: Configure');
    deploy();
    await screen.findByText('1 deployed, 1 failed');
    click(/Retry Failed/);
    click('Back');

    await pick('defender_xdr');
    expect(screen.queryByText(/Already deployed in this session/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next: Configure' })).toBeEnabled();
    click('Next: Configure');
    expect(screen.getByRole('button', { name: 'Deploy 2 Detections' })).toBeInTheDocument();
    click('Back');
    click('Back');

    await pick('sentinel');
    expect(screen.getByText('a — Already deployed in this session')).toBeInTheDocument();
    click('Next: Configure');
    deploy();
    expect(await screen.findByText('1 deployed, 1 skipped')).toBeInTheDocument();
    expect(screen.getByText('Already deployed in this session')).toBeInTheDocument();
    expect(spy.mock.calls.map(call => call[0].detectionId)).toEqual(['a', 'b', 'b']);
  });
});

describe('BulkDeployModal while a deployment is already running', () => {
  const three = [rule('a', 'KQL'), rule('b', 'KQL'), rule('c', 'KQL')];
  const running = (done: number, total: number) =>
    `A deployment to My sentinel is still running (${done} of ${total} done).`;
  const ALREADY = /already deployed to/;

  /** Vendor calls that stay open until the test settles them, oldest first. */
  const heldDeploys = () => {
    const waiting: { resolve: () => void; reject: (error: Error) => void }[] = [];
    const spy = vi.spyOn(integrationService, 'deployDetection').mockImplementation(
      () => new Promise((resolve, reject) => {
        waiting.push({ resolve: () => resolve({ vendor_rule_id: 'v1' } as never), reject });
      }) as never,
    );
    const settle = async (error?: Error) => act(async () => {
      const next = waiting.shift()!;
      if (error) next.reject(error);
      else next.resolve();
    });
    return { spy, settle };
  };

  /** A deployment started by another dialog. */
  const startElsewhere = (detections: Detection[]) => act(async () => {
    void bulkDeploy(detections, 'i-sentinel', () => {}, 'sentinel', {});
  });

  const startAndClose = async (detections: Detection[]) => {
    connectSiems('sentinel');
    const view = render(<BulkDeployModal detections={detections} onClose={vi.fn()} />);
    await pick('sentinel');
    click('Next: Configure');
    deploy();
    view.unmount();
  };

  it('finishes and notifies after the dialog is closed midway', async () => {
    const { spy, settle } = heldDeploys();
    await startAndClose(three);
    await settle();
    await settle(new Error('Vendor said no'));
    await settle();
    expect(spy.mock.calls.map(call => call[0].detectionId)).toEqual(['a', 'b', 'c']);
    expect(await notification()).toMatchObject({ title: 'Deployed 2/3 to My sentinel', message: '1 failed' });
  });

  it('warns a new dialog, skips the rules in that run, and follows it until it ends', async () => {
    const { settle } = heldDeploys();
    await startAndClose(three);
    await open('sentinel', [...three, rule('d', 'KQL')]);

    expect(screen.getByText(running(0, 3))).toBeInTheDocument();
    for (const id of ['a', 'b', 'c']) expect(screen.getByText(`${id} — Being deployed now`)).toBeInTheDocument();
    click('Next: Configure');
    expect(screen.getByRole('button', { name: 'Deploy 1 Detection' })).toBeInTheDocument();
    click('Back');

    await settle();
    expect(screen.getByText(running(1, 3))).toBeInTheDocument();
    expect(screen.queryByText(ALREADY)).not.toBeInTheDocument();

    await settle();
    await settle(new Error('Vendor said no'));
    expect(screen.queryByText(/is still running/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Being deployed now/)).not.toBeInTheDocument();
    // The failed rule is not remembered, so only the two that succeeded are counted.
    expect(screen.getByText('2 of these rules were already deployed to My sentinel since you opened this page. '
      + 'Deploying them again can create duplicates.')).toBeInTheDocument();
    click('Next: Configure');
    expect(screen.getByRole('button', { name: 'Deploy 4 Detections' })).toBeEnabled();
  });

  it('adds up two runs to the same SIEM', async () => {
    const { settle } = heldDeploys();
    await startElsewhere([rule('a', 'KQL'), rule('b', 'KQL')]);
    await startElsewhere([rule('c', 'KQL')]);
    await open('sentinel', [rule('d', 'KQL')]);
    expect(screen.getByText(running(0, 3))).toBeInTheDocument();
    await settle();
    expect(screen.getByText(running(1, 3))).toBeInTheDocument();
    await settle();
    await settle();
    expect(screen.queryByText(/is still running/)).not.toBeInTheDocument();
  });

  it('says nothing about another SIEM', async () => {
    deploySpy();
    await startElsewhere([rule('a', 'KQL')]);
    heldDeploys();
    await startElsewhere([rule('b', 'KQL')]);
    await open('defender_xdr', [rule('a', 'KQL'), rule('b', 'KQL')]);
    expect(screen.queryByText(/is still running/)).not.toBeInTheDocument();
    expect(screen.queryByText(ALREADY)).not.toBeInTheDocument();
    expect(screen.queryByText(/Being deployed now/)).not.toBeInTheDocument();
    click('Next: Configure');
    expect(screen.getByRole('button', { name: 'Deploy 2 Detections' })).toBeInTheDocument();
  });

  it('does not count a rule that is skipped for another reason as already deployed', async () => {
    deploySpy();
    await startElsewhere([rule('a', 'KQL'), rule('b', 'KQL')]);
    await open('sentinel', [rule('a', 'KQL'), rule('b', 'KQL', { status: 'Draft' } as Partial<Detection>)]);
    expect(screen.getByText('1 of these rules was already deployed to My sentinel since you opened this page. '
      + 'Deploying it again can create duplicates.')).toBeInTheDocument();
  });

  it('leaves out a rule that started deploying after Validate, and still accounts for it', async () => {
    const { spy, settle } = heldDeploys();
    await configure('sentinel', three);
    await startElsewhere([rule('a', 'KQL')]);
    deploy();
    await settle();
    await settle();
    await settle();
    expect(await screen.findByText('2 deployed, 1 skipped')).toBeInTheDocument();
    expect(screen.getByText('Being deployed now')).toBeInTheDocument();
    expect(spy.mock.calls.map(call => call[0].detectionId)).toEqual(['a', 'b', 'c']);
    expect(await notification()).toMatchObject({ title: 'Deployed 2/2 to My sentinel', message: '1 skipped' });
  });

  it('returns to Validate without starting when every rule started deploying elsewhere', async () => {
    const { spy } = heldDeploys();
    await configure('sentinel', [rule('a', 'KQL')]);
    await startElsewhere([rule('a', 'KQL')]);
    deploy();
    expect(screen.getByText('a — Being deployed now')).toBeInTheDocument();
    expect(screen.getByText(running(0, 1))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next: Configure' })).toBeDisabled();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  const WAS = 'Was being deployed when you reviewed the list';

  it('does not say a run that ended while on Configure is still deploying', async () => {
    const { settle } = heldDeploys();
    await startElsewhere([rule('a', 'KQL'), rule('b', 'KQL')]);
    await configure('sentinel', [rule('a', 'KQL'), rule('b', 'KQL'), rule('d', 'KQL')]);
    await settle();
    await settle(new Error('Vendor said no'));
    deploy();
    await settle(new Error('Still no'));

    expect(await screen.findByText('0 deployed, 2 skipped, 1 failed')).toBeInTheDocument();
    expect(screen.getAllByText(WAS)).toHaveLength(2);
    expect(screen.queryByText(/Being deployed now/)).not.toBeInTheDocument();

    click(/Retry Failed/);
    for (const id of ['a', 'b']) expect(screen.getByText(`${id} — ${WAS}`)).toBeInTheDocument();
    expect(screen.queryByText(/Being deployed now/)).not.toBeInTheDocument();
  });

  it('keeps a skipped reason true through Retry Failed once the other run ends', async () => {
    const { settle } = heldDeploys();
    await startElsewhere([rule('a', 'KQL')]);
    await configure('sentinel', [rule('a', 'KQL'), rule('d', 'KQL')]);
    deploy();
    // Calls in order: the other run's a, which ends that run, then our d.
    await settle();
    await settle(new Error('Vendor said no'));
    await screen.findByText('0 deployed, 1 skipped, 1 failed');

    click(/Retry Failed/);
    expect(screen.getByText(`a — ${WAS}`)).toBeInTheDocument();
    click('Next: Configure');
    deploy();
    await settle();
    expect(await screen.findByText('1 deployed, 1 skipped')).toBeInTheDocument();
    expect(screen.getByText(WAS)).toBeInTheDocument();
  });

  it('says a rule is being deployed now only while its run lasts', async () => {
    const { settle } = heldDeploys();
    await startElsewhere([rule('a', 'KQL'), rule('b', 'KQL')]);
    await configure('sentinel', [rule('a', 'KQL'), rule('d', 'KQL')]);
    deploy();
    // Calls in order: the other run's a, then our d. Finishing a leaves that run busy with b.
    await settle();
    await settle(new Error('Vendor said no'));
    await screen.findByText('0 deployed, 1 skipped, 1 failed');
    expect(screen.getByText('Being deployed now')).toBeInTheDocument();

    click(/Retry Failed/);
    expect(screen.getByText('a — Being deployed now')).toBeInTheDocument();
    await settle();
    expect(screen.getByText(`a — ${WAS}`)).toBeInTheDocument();
  });

  it('explains that the rules are busy, then continues once that run ends', async () => {
    const { spy, settle } = heldDeploys();
    await startElsewhere([rule('a', 'KQL')]);
    await open('sentinel', [rule('a', 'KQL')]);
    const busy = 'These detections are being deployed now. You can continue when that deployment ends.';
    expect(screen.getByText(busy)).toBeInTheDocument();
    expect(screen.queryByText(/None of these detections/)).not.toBeInTheDocument();

    await settle();
    expect(screen.queryByText(busy)).not.toBeInTheDocument();
    click('Next: Configure');
    deploy();
    await settle();
    expect(await screen.findByText('1 deployed')).toBeInTheDocument();
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('does not warn a dialog about what it deployed itself', async () => {
    deploySpy().mockRejectedValueOnce(new Error('Vendor said no'));
    await configure('sentinel', [rule('a', 'KQL'), rule('b', 'KQL')]);
    deploy();
    await screen.findByText('1 deployed, 1 failed');
    click(/Retry Failed/);
    expect(screen.queryByText(/is still running/)).not.toBeInTheDocument();
    expect(screen.queryByText(ALREADY)).not.toBeInTheDocument();
  });
});

describe('BulkDeployModal for Defender', () => {
  const ready = rule('good', 'KQL', { detectionQuery: 'DeviceEvents | take 1' } as Partial<Detection>);
  const missing = rule('no key column', 'KQL', { detectionQuery: 'DeviceEvents | summarize count() by FileName' } as Partial<Detection>);
  const note = '1 accepted by Defender, but may take about an hour to appear in the portal';

  it('names the rules that are not ready, and only for Defender', async () => {
    await open('defender_xdr', [ready, missing]);
    expect(screen.getByText('1 not ready as a Defender detection')).toBeInTheDocument();
    expect(screen.getByText('no key column')).toBeInTheDocument();
    expect(screen.queryByText('good')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next: Configure' })).toBeEnabled();
  });

  it('says nothing about readiness for Sentinel', async () => {
    await open('sentinel', [missing]);
    expect(screen.queryByText(/not ready/)).not.toBeInTheDocument();
  });

  it('says when an accepted rule is not listed yet, in the results and the notification', async () => {
    vi.spyOn(integrationService, 'deployDetection')
      .mockResolvedValueOnce({ vendor_rule_id: 'v1', response: { optimusVerification: { status: 'pending' } } } as never)
      .mockResolvedValueOnce({ vendor_rule_id: 'v2', response: { optimusVerification: { status: 'verified' } } } as never);
    await configure('defender_xdr', [ready, rule('other', 'KQL')]);
    deploy();
    expect(await screen.findByText('2 deployed')).toBeInTheDocument();
    expect(screen.getByText(`${note}.`)).toBeInTheDocument();
    expect((await notification()).message).toBe(note);
  });
});
