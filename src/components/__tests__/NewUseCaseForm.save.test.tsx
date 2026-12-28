import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createMemoryRouter, Link, RouterProvider } from 'react-router-dom';

const mocks = vi.hoisted(() => ({
  supabase: {} as { from?: () => unknown },
  showToast: vi.fn(),
  Stub: () => null,
}));

vi.mock('../../hooks/useBeforeUnload', () => ({ useBeforeUnload: vi.fn() }));
vi.mock('../../hooks/useToast', () => ({ useToast: () => ({ showToast: mocks.showToast }) }));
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
  parseSigmaTag: (id: string) => ({ type: 'technique', id }),
  resolveTechniqueFromDb: async () => null,
  resolveSoftwareFromDb: async () => null,
  batchResolveTechniques: async () => new Map(),
}));
// Heavy children are irrelevant to saving.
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
import { NavigationBlockerProvider } from '../../context/NavigationBlockerContext';
import { NewUseCaseForm } from '../NewUseCaseForm';

const DRAFT = { name: 'Encoded PowerShell', mitreAttackIds: [] };

/** The form behind the real router and blocker, with a sidebar link to leave by. */
const renderForm = (onSave = vi.fn().mockResolvedValue(undefined), initialDraft: { name: string } = DRAFT) => {
  const onCancel = vi.fn();
  const router = createMemoryRouter([
    {
      path: '/new',
      element: (
        <NavigationBlockerProvider>
          <Link to="/library">Sidebar link</Link>
          <NewUseCaseForm
            initialDraft={initialDraft}
            onSave={onSave}
            onCancel={onCancel}
            mitreFramework={null as never}
            userId="user-1"
          />
        </NavigationBlockerProvider>
      ),
    },
    { path: '/library', element: <p>Library page</p> },
  ], { initialEntries: ['/new'] });
  render(<RouterProvider router={router} />);
  return { onSave, onCancel, router };
};

const saveButton = () => screen.getByRole('button', { name: /Create Rule/ });
const nameField = () => screen.getByLabelText(/Detection Name/) as HTMLInputElement;
const click = (element: HTMLElement) => act(async () => { fireEvent.click(element); });
const dialog = () => screen.getByText('Unsaved Changes').parentElement!.parentElement!;
const saveAndLeave = () => click(within(dialog()).getByRole('button', { name: 'Save Changes' }));
const leaveBySidebar = () => click(screen.getByText('Sidebar link'));
const isGuarded = () => vi.mocked(useBeforeUnload).mock.calls.at(-1)?.[0];

const deferred = () => {
  let resolve: () => void = () => undefined;
  let reject: (e: Error) => void = () => undefined;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve: () => act(async () => resolve()), reject: () => act(async () => reject(new Error('offline'))) };
};

/** Holds every duplicate check open until the returned function is called. */
const deferDuplicateCheck = () => {
  const waiting: ((result: unknown) => void)[] = [];
  const query = { select: () => query, eq: () => query, neq: () => new Promise((resolve) => waiting.push(resolve)) };
  mocks.supabase.from = () => query;
  return { waiting, answer: (rows: unknown[]) => act(async () => waiting.forEach((finish) => finish({ data: rows }))) };
};

describe('NewUseCaseForm: Save Changes when leaving', () => {
  beforeEach(() => { vi.clearAllMocks(); delete mocks.supabase.from; });

  it.each([
    ['the Cancel button', () => click(screen.getByRole('button', { name: 'Cancel' }))],
    ['a sidebar link', leaveBySidebar],
  ])('stays on the form when the save fails, leaving by %s', async (_label, leave) => {
    const { onCancel, router } = renderForm(vi.fn().mockRejectedValue(new Error('offline')));
    fireEvent.change(nameField(), { target: { value: 'My edit' } });
    await leave();
    await saveAndLeave();

    expect(onCancel).not.toHaveBeenCalled();
    expect(router.state.location.pathname).toBe('/new');
    expect(nameField().value).toBe('My edit');
    expect(screen.queryByText('Unsaved Changes')).toBeNull();
    expect(mocks.showToast).toHaveBeenCalledWith('error', 'Save Failed', 'offline');
    expect(isGuarded()).toBe(true);
  });

  it('stays on the form when there is no name to save', async () => {
    const { onSave, router } = renderForm();
    fireEvent.change(nameField(), { target: { value: '' } });
    await leaveBySidebar();
    await saveAndLeave();

    expect(onSave).not.toHaveBeenCalled();
    expect(router.state.location.pathname).toBe('/new');
  });

  it('asks again, and can still leave, after a failed save', async () => {
    const onSave = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    const { router } = renderForm(onSave);
    await leaveBySidebar();
    await saveAndLeave();
    await leaveBySidebar();
    await saveAndLeave();

    expect(onSave).toHaveBeenCalledTimes(2);
    expect(router.state.location.pathname).toBe('/library');
  });

  it('leaves after a successful save', async () => {
    const { onSave, router } = renderForm();
    await leaveBySidebar();
    await saveAndLeave();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(router.state.location.pathname).toBe('/library');
  });

  it('still protects a pre-filled draft after a failed save and more typing', async () => {
    renderForm(vi.fn().mockRejectedValue(new Error('offline')));
    await click(saveButton());
    fireEvent.change(nameField(), { target: { value: 'Changed' } });
    fireEvent.change(nameField(), { target: { value: DRAFT.name } });

    expect(isGuarded()).toBe(true);
  });
});

describe('NewUseCaseForm: saving twice', () => {
  beforeEach(() => { vi.clearAllMocks(); delete mocks.supabase.from; });

  it.each([
    ['two clicks', () => fireEvent.click(saveButton())],
    ['a click and Ctrl+S', () => fireEvent.keyDown(window, { key: 's', ctrlKey: true })],
  ])('saves once for %s during the duplicate check', async (_label, second) => {
    const check = deferDuplicateCheck();
    const { onSave } = renderForm();
    await click(saveButton());
    await act(async () => { second(); });
    await check.answer([]);

    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('saves once for two presses while the save is being written', async () => {
    const write = deferred();
    const { onSave } = renderForm(vi.fn().mockReturnValue(write.promise));
    await act(async () => { fireEvent.click(saveButton()); fireEvent.click(saveButton()); });
    await act(async () => { fireEvent.keyDown(window, { key: 's', ctrlKey: true }); });
    await write.resolve();

    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('saves once for two presses of Save Changes in the leave dialog', async () => {
    const { onSave } = renderForm();
    await leaveBySidebar();
    const button = within(dialog()).getByRole('button', { name: 'Save Changes' });
    await act(async () => { button.click(); button.click(); });

    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('can save again after a failure, as the same detection', async () => {
    const onSave = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    renderForm(onSave);
    await click(saveButton());
    await click(saveButton());

    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave.mock.calls[0][0].id).toBeTruthy();
    expect(onSave.mock.calls[1][0].id).toBe(onSave.mock.calls[0][0].id);
  });

  it('can save again at once after Cancel abandons a waiting save', async () => {
    const check = deferDuplicateCheck();
    const { onSave } = renderForm();
    await click(saveButton());
    await leaveBySidebar();
    await click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    await click(saveButton());
    expect(check.waiting).toHaveLength(2);
    await check.answer([]);

    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('Save Changes in the leave dialog takes over from a save still checking for duplicates', async () => {
    const check = deferDuplicateCheck();
    const { onSave, router } = renderForm();
    await click(saveButton());
    await leaveBySidebar();
    await saveAndLeave();
    await check.answer([]);

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(router.state.location.pathname).toBe('/library');
  });

  it('Cancel during the write does not allow a second save', async () => {
    const write = deferred();
    const { onSave } = renderForm(vi.fn().mockReturnValue(write.promise));
    await leaveBySidebar();
    await saveAndLeave();
    await click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    await act(async () => { fireEvent.keyDown(window, { key: 's', ctrlKey: true }); });
    await write.resolve();

    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('Save Changes waits for a save being written, then saves the later edit and leaves', async () => {
    const write = deferred();
    const { onSave, router } = renderForm(vi.fn().mockReturnValueOnce(write.promise).mockResolvedValue(undefined));
    await click(saveButton());
    fireEvent.change(nameField(), { target: { value: 'Later edit' } });
    await leaveBySidebar();
    const save = () => within(dialog()).getByRole('button', { name: 'Save Changes' }) as HTMLButtonElement;
    expect(save().disabled).toBe(true);

    await write.resolve();
    expect(save().disabled).toBe(false);
    await saveAndLeave();
    expect(onSave.mock.calls.map(([saved]) => saved.name)).toEqual([DRAFT.name, 'Later edit']);
    expect(router.state.location.pathname).toBe('/library');
  });

  it('Save Anyway saves once', async () => {
    const check = deferDuplicateCheck();
    const { onSave } = renderForm();
    await click(saveButton());
    await check.answer([{ id: 'other', name: DRAFT.name, detectionQuery: '' }]);
    const button = screen.getByRole('button', { name: 'Save Anyway' });
    await act(async () => { button.click(); button.click(); });

    expect(onSave).toHaveBeenCalledTimes(1);
  });
});
