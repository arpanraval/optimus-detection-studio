import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { Detection } from '../../../../types';
import { OverviewTab } from '../OverviewTab';

vi.mock('../../PackMembershipCard', () => ({ PackMembershipCard: () => null }));
vi.mock('../../../sync/DetectionDriftBanner', () => ({ DetectionDriftBanner: () => null }));

const detection = (over: Partial<Detection> = {}) => ({
  id: 'd1', name: 'Rule', description: '', status: 'Testing', severity: 'High', source_rule_id: null,
  mitreAttackIds: [], linkedGroups: [], linkedSoftware: [], linkedCampaigns: [], platforms: [], references: [], tags: [],
  ...over,
}) as unknown as Detection;

it('names empty fields once instead of showing an empty card for each', () => {
  render(<OverviewTab detection={detection()} />);
  expect(screen.getByText('High')).toBeTruthy();
  expect(screen.getByText('Not filled in:').parentElement!.textContent).toBe(
    'Not filled in: Description, Detection Type, Author, Target Technology, Primary Log Source, Platforms, '
    + 'Data Components, MITRE ATT&CK, Threat Groups, Software / Tools, Campaigns, References, Associated CVEs, Tags',
  );
  for (const title of ['Data Sources & Platforms', 'Threat Context & Classification', 'Metadata']) {
    expect(screen.queryByText(title)).toBeNull();
  }
});

it('shows everything that is filled in', () => {
  render(<OverviewTab detection={detection({
    description: 'Finds things', detectionType: 'Detection', author: 'Team', technology: 'Windows', logSource: 'Sysmon',
    platforms: ['Endpoint'], dataComponents: ['Process Creation'], mitreAttackIds: ['T1059.001'], tags: ['lab'],
    linkedGroups: [{ mitre_id: 'G0007', name: 'APT28' }], linkedSoftware: [{ mitre_id: 'S0002', name: 'Mimikatz' }],
    linkedCampaigns: [{ mitre_id: 'C0024', name: 'SolarWinds' }], references: ['https://example.com/a'],
    associatedCVEs: ['CVE-2026-1'],
  } as unknown as Partial<Detection>)} />);
  for (const text of ['Finds things', 'Team', 'Windows', 'Sysmon', 'Endpoint', 'Process Creation', 'T1059.001', 'APT28',
    'Mimikatz', 'SolarWinds', 'https://example.com/a', 'CVE-2026-1', '#lab']) {
    expect(screen.getByText(text)).toBeTruthy();
  }
  expect(screen.queryByText('Not filled in:')).toBeNull();
});
