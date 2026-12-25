import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';

type Technique = { id: string; name: string; tactic: string };
type Software = { id: string; name: string; type: 'tool'; relatedGroups: { id: string; name: string }[] };

const mocks = vi.hoisted(() => ({
  techniques: [] as { ids: string[]; resolve: (r: Map<string, unknown>) => void; reject: (e: Error) => void }[],
  software: [] as { id: string; resolve: (r: unknown) => void }[],
  supabase: {} as { from?: () => unknown },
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
vi.mock('../../lib/supabaseClient', () => ({ supabase: mocks.supabase }));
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
  const onCancel = vi.fn();
  const { unmount } = render(
    <NewUseCaseForm
      initialDraft={{ name: 'Encoded PowerShell', mitreAttackIds: [] }}
      onSave={onSave}
      onCancel={onCancel}
      mitreFramework={null as never}
      userId="user-1"
    />,
  );
  return { onSave, onCancel, unmount, field: screen.getByLabelText('Technique / Tactic / Software IDs') };
};

const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const saveButton = () => screen.getByRole('button', { name: /Create Rule/ });
const nameField = () => screen.getByLabelText(/Detection Name/);
const backButton = 'Cancel';

/** Holds the duplicate check open until the returned function is called. */
const deferDuplicateCheck = () => {
  let finish: (result: unknown) => void = () => undefined;
  const query = { select: () => query, eq: () => query, neq: () => new Promise((resolve) => { finish = resolve; }) };
  mocks.supabase.from = () => query;
  return (rows: unknown[]) => act(async () => finish({ data: rows }));
};

describe('NewUseCaseForm technique ID field', () => {
  beforeEach(() => {
    mocks.techniques.length = 0;
    mocks.software.length = 0;
    delete mocks.supabase.from;
    vi.mocked(useBeforeUnload).mockClear();
  });

  afterEach(() => vi.useRealTimers());

  it('a slow lookup of an earlier value never replaces a later one', async () => {
    const { field } = renderForm();
    type(field, 'T1059.00');
    fireEvent.blur(field);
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

  it.each([
    ['no duplicate', []],
    ['a duplicate, then Save Anyway', [{ id: 'other', name: 'Encoded PowerShell', detectionQuery: '' }]],
  ])('keeps the ID when the lookup finishes during the duplicate check: %s', async (_label, rows) => {
    const answerDuplicates = deferDuplicateCheck();
    const { field, onSave } = renderForm();
    type(field, 'T1059.001');
    await act(async () => fireEvent.click(saveButton()));
    await answer(['T1059.001'], technique('T1059.001', 'PowerShell'));
    await answerDuplicates(rows);
    if (rows.length) await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save Anyway' })));

    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ mitreAttackIds: ['T1059.001'], mitreTechniques: ['PowerShell'] }),
    );
  });

  it('saves edits made while it was waiting for the lookup', async () => {
    const { field, onSave } = renderForm();
    type(field, 'T1059.001');
    await act(async () => fireEvent.click(saveButton()));
    type(nameField(), 'Renamed during wait');
    type(field, 'T1105');
    await answer(['T1059.001'], technique('T1059.001', 'PowerShell'));
    await answer(['T1105'], technique('T1105', 'Ingress Tool Transfer'));

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Renamed during wait',
        mitreAttackIds: ['T1105'],
        mitreTechniques: ['Ingress Tool Transfer'],
      }),
    );
    expect(vi.mocked(useBeforeUnload).mock.calls.at(-1)?.[0]).toBe(false);
  });

  it('Cancel then Discard during the wait abandons the save', async () => {
    const { field, onSave } = renderForm();
    type(field, 'T1059.001');
    await act(async () => fireEvent.click(saveButton()));
    fireEvent.click(screen.getByRole('button', { name: backButton }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await answer(['T1059.001'], technique('T1059.001', 'PowerShell'));

    expect(onSave).not.toHaveBeenCalled();
  });

  it('Cancel in the dialog stays on the form when the pending save finishes', async () => {
    const { field, onCancel } = renderForm();
    type(field, 'T1059.001');
    fireEvent.click(screen.getByRole('button', { name: backButton }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save Changes' })));
    const dialog = screen.getByText('Unsaved Changes').parentElement!.parentElement!;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    type(nameField(), 'Typed after Cancel');
    await answer(['T1059.001'], technique('T1059.001', 'PowerShell'));

    expect(onCancel).not.toHaveBeenCalled();
    expect((nameField() as HTMLInputElement).value).toBe('Typed after Cancel');
    expect(saveButton().hasAttribute('disabled')).toBe(false);
  });

  it('Discard during the duplicate check abandons the save', async () => {
    const answerDuplicates = deferDuplicateCheck();
    const { onSave } = renderForm();
    await act(async () => fireEvent.click(saveButton()));
    fireEvent.click(screen.getByRole('button', { name: backButton }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await answerDuplicates([]);

    expect(onSave).not.toHaveBeenCalled();
  });

  it('leaving the form during the wait abandons the save', async () => {
    const { field, onSave, unmount } = renderForm();
    type(field, 'T1059.001');
    await act(async () => fireEvent.click(saveButton()));
    unmount();
    await answer(['T1059.001'], technique('T1059.001', 'PowerShell'));

    expect(onSave).not.toHaveBeenCalled();
  });

  it('focusing the field without typing keeps an unknown ID and its typed name', async () => {
    const { field } = renderForm();
    type(field, 'T10');
    fireEvent.blur(field);
    await answer(['T10']);
    fireEvent.change(screen.getByPlaceholderText('Enter name manually...'), { target: { value: 'My name' } });
    await act(async () => { fireEvent.focus(field); });

    expect(screen.getByText('My name')).toBeTruthy();
    expect(mocks.techniques).toHaveLength(1);
  });

  it('resolves at once when a chip is removed after typing', async () => {
    const { field } = renderForm();
    fireEvent.focus(field);
    type(field, 'T1059, T10');
    await answer(['T1059'], technique('T1059', 'Command and Scripting Interpreter'));
    const chip = screen.getByText('Command and Scripting Interpreter').closest('.rounded-xl') as HTMLElement;
    fireEvent.click(chip.querySelector('button') as HTMLElement);

    expect(mocks.techniques.at(-1)?.ids).toEqual(['T10']);
  });

  it('stops waiting for a lookup that never answers, and looks it up again next time', async () => {
    vi.useFakeTimers();
    const { field, onSave } = renderForm();
    type(field, 'T1059.001');
    await act(async () => fireEvent.click(saveButton()));
    await act(() => vi.advanceTimersByTimeAsync(9999));
    expect(onSave).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));

    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ mitreAttackIds: ['T1059.001'] }));
    expect(saveButton().hasAttribute('disabled')).toBe(false);
    expect(screen.getByPlaceholderText('Enter name manually...')).toBeTruthy();

    await act(async () => fireEvent.click(saveButton()));
    expect(mocks.techniques).toHaveLength(2);
    await answer(['T1059.001'], technique('T1059.001', 'PowerShell'));
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ mitreTechniques: ['PowerShell'] }));
  });

  it('keeps a name typed for an ID whose lookup failed', async () => {
    const { field, onSave } = renderForm();
    type(field, 'T1059');
    await act(async () => mocks.techniques[0].reject(new Error('offline')));
    fireEvent.change(screen.getByPlaceholderText('Enter name manually...'), { target: { value: 'My name' } });
    await act(async () => fireEvent.click(saveButton()));
    await act(async () => mocks.techniques[1].reject(new Error('offline')));

    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ mitreTechniques: ['My name'] }));
  });
});
