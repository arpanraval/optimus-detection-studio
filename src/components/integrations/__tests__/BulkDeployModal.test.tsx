import React from 'react';
import '@testing-library/jest-dom/vitest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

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

import { BulkDeployModal } from '../BulkDeployModal';
import { integrationService } from '../../../lib/integrationService';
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

beforeEach(() => {
  vi.restoreAllMocks();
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
    expect(spy.mock.calls[0][0].ruleConfig).toMatchObject({ category: 'Persistence', severity: 'medium' });
  });

  it.each([
    ['sentinel', 'Rules will be created disabled.'],
    ['elastic', 'Rules will be created disabled.'],
    ['crowdstrike', 'Rules will be created disabled.'],
    ['chronicle', 'Rules will be created disabled.'],
    ['splunk', 'Rules will be created enabled and start running.'],
    ['defender_xdr', 'Rules will be created enabled and start running.'],
  ])('says whether %s rules will be enabled', async (provider, text) => {
    await configure(provider, [rule('a', LANGUAGES[provider])]);
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it.each(['sentinel', 'elastic'])('follows the %s enable setting', async (provider) => {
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
