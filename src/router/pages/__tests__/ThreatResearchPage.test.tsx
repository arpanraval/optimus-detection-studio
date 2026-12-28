import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  behaviour, detection, rejected, session, siemTest,
} from '@/components/threat-research/__tests__/siemTestFixtures';
import type { GeneratedDetection } from '@/types/threatResearch';
import { ThreatResearchPage } from '../ThreatResearchPage';

const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('@/hooks/useToast', () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock('@/context/PermissionsContext', () => ({ usePermissions: () => ({ hasRole: () => true, isLoading: false }) }));
vi.mock('@/lib/threatResearchService', () => ({ listSessions: mocks.list, deleteSession: vi.fn() }));
vi.mock('@/components/threat-research/NewResearchModal', () => ({ NewResearchModal: () => null }));

/** Shows a session with these detections and returns the text of its "Detections" cell. */
async function show(...detections: Partial<GeneratedDetection>[]) {
  const parent = behaviour(detection());
  parent.opportunities = detections.map((over, i) => ({
    ...parent.opportunities[0], id: `o${i + 1}`, detection: detection(over),
  }));
  const current = session(detection());
  mocks.list.mockResolvedValue([{ ...current, tree: { ...current.tree, behaviours: [parent] } }]);
  render(<MemoryRouter><ThreatResearchPage /></MemoryRouter>);
  return (await screen.findByText(/ saved/)).textContent;
}
const verdict = (value: string) => ({ qa: { verdict: value } }) as Partial<GeneratedDetection>;

beforeEach(() => { vi.resetAllMocks(); });

describe('the detections that are ready on the research overview', () => {
  it('counts those of a new session', async () => {
    expect(await show({}, { siem_test: siemTest() }, { saved_detection_id: 's1' })).toBe('1 / 3 saved· 2 ready');
    expect(screen.getByTitle('2 detections ready to review, not saved yet')).toBeTruthy();
  });

  it('counts those of an old session, whatever QA said', async () => {
    expect(await show(verdict('pass'), verdict('fail'))).toBe('0 / 2 saved· 2 ready');
  });

  it.each<[string, Partial<GeneratedDetection>]>([
    ['was rejected by the SIEM', { siem_test: rejected() }], ['was discarded', { archived: true }],
    ['is saved', { saved_detection_id: 's1' }], ['has no query', { query: ' ' }],
    ['could not be written', { qa_error: 'engineer_failed' }],
  ])('leaves out one that %s', async (_name, over) => {
    expect(await show(over, {})).toMatch(/· 1 ready$/);
    expect(screen.getByTitle('1 detection ready to review, not saved yet')).toBeTruthy();
  });
});

it('names the agents that there are', async () => {
  await show({});
  expect(screen.getByText('AI agents · Research → Attack → Planner → Engineer')).toBeTruthy();
  expect(screen.getByText(/four AI agents will collaborate/)).toBeTruthy();
});

it('names the same number of agents before the first session', async () => {
  mocks.list.mockResolvedValue([]);
  render(<MemoryRouter><ThreatResearchPage /></MemoryRouter>);
  expect(await screen.findByText(/four agents will collaborate/)).toBeTruthy();
  expect(screen.queryByText(/five/)).toBeNull();
});
