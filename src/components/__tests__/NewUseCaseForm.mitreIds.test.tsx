import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

type Technique = { id: string; name: string; tactic: string };
type Software = { id: string; name: string; type: 'tool'; relatedGroups: { id: string; name: string }[] };

const mocks = vi.hoisted(() => ({
  techniques: [] as { ids: string[]; resolve: (r: Map<string, unknown>) => void; reject: (e: Error) => void }[],
  software: [] as { id: string; resolve: (r: unknown) => void }[],
  Stub: () => null,
}));

vi.mock('../../hooks/useBeforeUnload', () => ({ useBeforeUnload: vi.fn() }));
vi.mock('../../context/NavigationBlockerContext', () => ({
  useRegisterNavigationBlocker: vi.fn(),
  useNavigationBlocker: () => ({ isBlocked: false, activeBlockerId: null }),
}));
vi.mock('../../hooks/useToast', () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock('../../hooks/useAuditLog', () => ({ useAuditLog: () => ({ logEvent: vi.fn() }) }));
vi.mock('../../hooks/useDetectionQuality', () => ({
  useDetectionQuality: () => ({ calculateQuality: () => ({ score: 0, breakdown: {}, suggestions: [] }) }),
}));
vi.mock('../../lib/supabaseClient', () => ({ supabase: {} }));
vi.mock('../../lib/aiService', () => ({ generateAIJSON: vi.fn() }));
vi.mock('@/services/attack-rule-map/AttackRuleMapService', () => ({ attackRuleMapService: {} }));
vi.mock('../../mitre', () => ({
  getMitreDataById: () => null,
  MITRE_TACTICS: [],
  TACTIC_MAP: {},
  parseSigmaTag: (id: string) => ({ type: /^s/i.test(id) ? 'software' : 'technique', id: id.toUpperCase() }),
  resolveTechniqueFromDb: async () => null,
  resolveSoftwareFromDb: (id: string) => new Promise((resolve) => mocks.software.push({ id, resolve })),
  batchResolveTechniques: (ids: string[]) =>
    new Promise((resolve, reject) => mocks.techniques.push({ ids: [...ids], resolve, reject })),
}));
// Heavy children are irrelevant to technique IDs.
vi.mock('../detection/editors/MultiQueryEditor', () => ({ MultiQueryEditor: mocks.Stub }));
vi.mock('../detection/editors/InvestigationStepsEditor', () => ({ InvestigationStepsEditor: mocks.Stub }));
vi.mock('../detection/editors/StringArrayEditor', () => ({ StringArrayEditor: mocks.Stub }));
vi.mock('../detection/AISuggestDropdown', () => ({ AISuggestDropdown: mocks.Stub, FieldGroup: mocks.Stub }));
vi.mock('../pickers/MitreEntityPicker', () => ({ MitreEntityPicker: mocks.Stub }));
vi.mock('../QualityScore', () => ({ QualityScore: mocks.Stub }));
vi.mock('../patterns/ConventionHintsPanel', () => ({ ConventionHintsPanel: mocks.Stub }));
vi.mock('../detection/MitreTechniqueSearch', () => ({ MitreTechniqueSearch: mocks.Stub }));
vi.mock('../detection/DetectionInsightsPanel', () => ({ DetectionInsightsPanel: mocks.Stub }));
vi.mock('../ui', () => ({ Breadcrumb: mocks.Stub }));

import { useBeforeUnload } from '../../hooks/useBeforeUnload';
import { NewUseCaseForm } from '../NewUseCaseForm';

const technique = (id: string, name: string): [string, Technique] => [id, { id, name, tactic: 'Execution' }];

/** Answers every pending lookup for exactly these IDs. */
const answer = async (ids: string[], ...found: [string, Technique][]) => {
  const pending = mocks.techniques.filter((c) => c.ids.join() === ids.join());
  expect(pending.length).toBeGreaterThan(0);
  await act(async () => pending.forEach((c) => c.resolve(new Map(found))));
};

const renderForm = (onSave = vi.fn().mockResolvedValue(undefined)) => {
  render(
    <NewUseCaseForm
      initialDraft={{ name: 'Encoded PowerShell', mitreAttackIds: [] }}
      onSave={onSave}
      onCancel={vi.fn()}
      mitreFramework={null as never}
      userId="user-1"
    />,
  );
  return { onSave, field: screen.getByLabelText('Technique / Tactic / Software IDs') };
};

const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const saveButton = () => screen.getByRole('button', { name: /Create Rule/ });

describe('NewUseCaseForm technique ID field', () => {
  beforeEach(() => {
    mocks.techniques.length = 0;
    mocks.software.length = 0;
  });

  it('a slow lookup of an earlier value never replaces a later one', async () => {
    const { field } = renderForm();
    type(field, 'T1059.00');
    type(field, 'T1059.001');
    await answer(['T1059.001'], technique('T1059.001', 'PowerShell'));
    await answer(['T1059.00']);

    expect(screen.getByText('PowerShell')).toBeTruthy();
    expect(screen.queryByText('Unknown Technique')).toBeNull();
    expect(screen.queryByPlaceholderText('Enter name manually...')).toBeNull();
    expect(screen.queryByText('Resolving...')).toBeNull();
  });

  it('a cancelled lookup adds no linked software or groups', async () => {
    const { field, onSave } = renderForm();
    type(field, 'S0190');
    type(field, 'T1105');
    await answer(['T1105'], technique('T1105', 'Ingress Tool Transfer'));
    await act(async () =>
      mocks.software[0].resolve({
        id: 'S0190',
        name: 'BITSAdmin',
        type: 'tool',
        relatedGroups: [{ id: 'G0087', name: 'APT39' }],
      } satisfies Software),
    );
    await act(async () => fireEvent.click(saveButton()));

    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ mitreAttackIds: ['T1105'], linkedSoftware: [], linkedGroups: [] }),
    );
  });

  it('a half-typed ID shows no unknown chip until the field loses focus', async () => {
    const { field } = renderForm();
    fireEvent.focus(field);
    type(field, 'T10');
    expect(mocks.techniques).toHaveLength(0);
    expect(screen.queryByPlaceholderText('Enter name manually...')).toBeNull();

    fireEvent.blur(field);
    await answer(['T10']);
    expect(screen.getByPlaceholderText('Enter name manually...')).toBeTruthy();
  });

  it('saving while an ID is still being looked up keeps the ID', async () => {
    const { field, onSave } = renderForm();
    type(field, 'T1059.001, S0190');
    await act(async () => fireEvent.click(saveButton()));
    expect(onSave).not.toHaveBeenCalled();
    expect(saveButton().hasAttribute('disabled')).toBe(true);

    await answer(['T1059.001'], technique('T1059.001', 'PowerShell'));
    await act(async () =>
      mocks.software.forEach((c) => c.resolve({ id: 'S0190', name: 'BITSAdmin', type: 'tool', relatedGroups: [] })),
    );

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        mitreAttackIds: ['T1059.001'],
        mitreTechniques: ['PowerShell'],
        linkedSoftware: [{ mitre_id: 'S0190', name: 'BITSAdmin' }],
      }),
    );
  });

  it('a save that waited for a lookup leaves no unsaved changes behind', async () => {
    const { field } = renderForm();
    type(field, 'T1059.001');
    await act(async () => fireEvent.click(saveButton()));
    await answer(['T1059.001'], technique('T1059.001', 'PowerShell'));

    expect(vi.mocked(useBeforeUnload).mock.calls.at(-1)?.[0]).toBe(false);
  });

  it('keeps an unfinished ID when saved with the keyboard while still in the field', async () => {
    const { field, onSave } = renderForm();
    fireEvent.focus(field);
    type(field, 'T10');
    await act(async () => fireEvent.keyDown(window, { key: 's', ctrlKey: true }));
    await answer(['T10']);

    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ mitreAttackIds: ['T10'] }));
  });

  it('still saves the ID when the lookup fails', async () => {
    const { field, onSave } = renderForm();
    type(field, 'T1059');
    await act(async () => fireEvent.click(saveButton()));
    await act(async () => mocks.techniques.forEach((c) => c.reject(new Error('offline'))));

    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ mitreAttackIds: ['T1059'] }));
    expect(saveButton().hasAttribute('disabled')).toBe(false);
    expect(screen.queryByText('Resolving...')).toBeNull();
  });
});
