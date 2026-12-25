import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Detection } from '../../../types';

const mocks = vi.hoisted(() => ({
  start: vi.fn(),
  poll: vi.fn(),
  tool: vi.fn(),
  cancel: vi.fn(),
}));

vi.mock('../../../lib/finetuneService', () => ({ finetuneService: mocks }));

const history = vi.hoisted(() => ({ entries: [] as unknown[] }));
vi.mock('../../../hooks/useFinetuneHistory', () => ({
  useFinetuneHistory: () => ({ entries: history.entries, loading: false, error: null }),
}));

import { SiemFinetunePanel } from '../SiemFinetunePanel';
import { FinetuneHistoryList } from '../FinetuneHistoryList';

const detection = { id: 'det-1', name: 'Managed Identity Sign-In Activity' } as unknown as Detection;
const runningPoll = {
  status: 'running', timeline: [], pendingTools: [], queryCount: 0, result: null, usage: null,
};

function renderPanel(strict: boolean) {
  const panel = (
    <SiemFinetunePanel
      detection={detection}
      integrationId="int-1"
      windowDays={30}
      baselineHitCount={100}
      preflightRunId="pf-1"
      onApplyRefinement={() => {}}
    />
  );
  return render(strict ? <React.StrictMode>{panel}</React.StrictMode> : panel);
}

describe('SiemFinetunePanel start → poll loop', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.start.mockResolvedValue({ runId: 'run-1', sessionId: 'sesn_1' });
    mocks.poll.mockResolvedValue(runningPoll);
  });

  it('polls the run after start resolves (production render, no StrictMode)', async () => {
    renderPanel(false);
    await waitFor(() => expect(mocks.start).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.poll).toHaveBeenCalledWith('run-1'));
  });

  it('polls the run after start resolves under React.StrictMode (dev server render)', async () => {
    renderPanel(true);
    await waitFor(() => expect(mocks.start).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.poll).toHaveBeenCalledWith('run-1'));
  });
});

describe('SiemFinetunePanel failed run', () => {
  const timeline = [
    {
      kind: 'query', id: 'q1', toolUseId: 't1', purpose: 'Group matches by account', kql: 'SigninLogs | take 1',
      status: 'done', rowCount: 4, isError: false,
    },
    {
      kind: 'query', id: 'q2', toolUseId: 't2', purpose: 'Check source addresses', kql: 'SigninLogs | take 2',
      status: 'pending', rowCount: null, isError: false,
    },
    { kind: 'message', id: 'm1', text: 'One service account drives most matches.' },
  ];
  const failedPoll = { ...runningPoll, status: 'failed', timeline, queryCount: 2 };
  const TIMEOUT = 'The AI ran out of time before it could finish.';
  const GENERAL = 'The fine-tuning run did not finish.';

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.start.mockResolvedValue({ runId: 'run-1', sessionId: 'sesn_1' });
  });

  it('keeps the steps, the final note and the cost when the run times out', async () => {
    mocks.poll.mockResolvedValue({
      ...failedPoll,
      errorMessage: 'timeout',
      usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cost_usd: 1.234 },
    });
    renderPanel(true);

    expect(await screen.findByText(TIMEOUT)).toBeTruthy();
    expect(screen.getByText('Nothing was changed. The steps below show what it found.')).toBeTruthy();
    expect(screen.getByText('Group matches by account')).toBeTruthy();
    expect(screen.getByText('One service account drives most matches.')).toBeTruthy();
    expect(screen.getByText('Run cost ≈ $1.23')).toBeTruthy();
    // A step the run never finished must not look as if it is still working.
    expect(screen.getByText('not finished')).toBeTruthy();
    expect(screen.queryByText(/Investigating/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Stop finetuning/ })).toBeNull();
  });

  it.each([
    ['there is no reason', null],
    ['the reason is internal text', 'APIError 500 req_abc123'],
    ['an older server sends no errorMessage', undefined],
  ])('shows the general message and the steps when %s', async (_name, errorMessage) => {
    mocks.poll.mockResolvedValue(errorMessage === undefined ? failedPoll : { ...failedPoll, errorMessage });
    renderPanel(false);

    expect(await screen.findByText(GENERAL)).toBeTruthy();
    expect(screen.getByText('One service account drives most matches.')).toBeTruthy();
    expect(screen.queryByText(TIMEOUT)).toBeNull();
    expect(screen.queryByText(/req_abc123/)).toBeNull();
    expect(screen.queryByText(/Run cost/)).toBeNull();
  });

  it('does not mention steps when there are none', async () => {
    mocks.poll.mockResolvedValue({ ...failedPoll, timeline: [], errorMessage: 'timeout' });
    renderPanel(false);

    expect(await screen.findByText(TIMEOUT)).toBeTruthy();
    expect(screen.getByText('Nothing was changed.')).toBeTruthy();
    expect(screen.queryByText(/steps below/)).toBeNull();
    expect(screen.queryByTestId('finetune-steps')).toBeNull();
  });

  const ASSEMBLING = 'Assembling the refinement ladder…';
  const NOT_FINISHED = 'The refinements were not finished.';

  it.each([
    ['a pending', 'pending'],
    ['a rejected (done)', 'done'],
  ])('does not say the ladder is still being assembled after %s submit', async (_name, status) => {
    const submit = { kind: 'submit', id: 's1', toolUseId: 't3', status };
    mocks.poll.mockResolvedValue({ ...failedPoll, timeline: [...timeline, submit], errorMessage: 'timeout' });
    renderPanel(false);

    expect(await screen.findByText(NOT_FINISHED)).toBeTruthy();
    expect(screen.queryByText(ASSEMBLING)).toBeNull();
  });

  it('keeps the submit step text on a completed run', async () => {
    mocks.poll.mockResolvedValue({
      ...failedPoll,
      status: 'completed',
      timeline: [{ kind: 'submit', id: 's1', toolUseId: 't3', status: 'done' }],
      result: { summary: 'One account.', baseline_hit_count: 100, refinements: [] },
    });
    renderPanel(false);

    expect(await screen.findByText(ASSEMBLING)).toBeTruthy();
    expect(screen.queryByText(NOT_FINISHED)).toBeNull();
  });

  it('shows the steps that arrive with the poll that reports the failure', async () => {
    mocks.poll
      .mockResolvedValueOnce({ ...runningPoll, timeline: timeline.slice(0, 1), queryCount: 1 })
      .mockResolvedValue({ ...failedPoll, errorMessage: 'timeout' });
    renderPanel(false);

    expect(await screen.findByText('Group matches by account')).toBeTruthy();
    expect(screen.queryByText(TIMEOUT)).toBeNull();
    expect(await screen.findByText(TIMEOUT, {}, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByText('Check source addresses')).toBeTruthy();
    expect(screen.getByText('One service account drives most matches.')).toBeTruthy();
  });
});

describe('nothing safe to remove', () => {
  const result = {
    summary: 'Every match is a <b>different</b> host.', baseline_hit_count: 100, refinements: [],
    no_change_reason: 'No group is clearly benign. Excluding one would hide real activity.',
  };
  const expectNoChange = () => {
    expect(screen.getByText('No safe refinement found')).toBeTruthy();
    // Both are shown exactly as written, never as markup.
    expect(screen.getByText(result.summary)).toBeTruthy();
    expect(screen.getByText(result.no_change_reason)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Apply/ })).toBeNull();
    expect(screen.queryByText(/Refinement/)).toBeNull();
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.start.mockResolvedValue({ runId: 'run-1', sessionId: 'sesn_1' });
  });

  it('shows the reason in the panel, with nothing to apply', async () => {
    mocks.poll.mockResolvedValue({ ...runningPoll, status: 'completed', result });
    renderPanel(false);

    expect(await screen.findByText('No safe refinement found')).toBeTruthy();
    expectNoChange();
  });

  it('shows the reason in the history list, with nothing to apply', () => {
    history.entries = [{
      id: 'run-1', status: 'completed', provider: 'elastic', window_days: 14, baseline_hit_count: 100,
      result, usage: null, error_message: null, created_at: '2026-12-25T10:00:00Z',
    }];
    render(<MemoryRouter><FinetuneHistoryList detectionId="det-1" /></MemoryRouter>);

    expectNoChange();
  });
});
