import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { FinetuneRefinement } from '../../../types/finetune';
import type { CrowdStrikeFinetuneRefinement } from '../../../types/crowdstrikeFinetune';
import { CrowdStrikeFinetuneLadderCard } from '../CrowdStrikeFinetuneLadderCard';
import { FinetuneLadderCard } from '../FinetuneLadderCard';
import { FinetuneRunFindings } from '../FinetuneRunFindings';
import { SameResultNote } from '../SameResultNote';

vi.mock('../../../hooks/useToast', () => ({ useToast: () => ({ showToast: vi.fn() }) }));

const refinement = {
  level: 1, title: 'Exclude service account', kql: 'a : "b" and not c : "d"', reasoning: 'Noise.', confidence: 'high',
  coverage_tradeoff: '- Misses abuse of the service account.\n- Second point.',
  noise_reduction_pct: 90, measured_hit_count: 4,
} as FinetuneRefinement;

it('always shows the main risk, and marks what was added to the query', () => {
  const { container } = render(<FinetuneLadderCard refinement={refinement} baselineHitCount={40}
    onApply={vi.fn()} originalQuery={'a : "b"'} />);
  expect(screen.getAllByText(/Misses abuse of the service account/)[0].closest('details')).toBeNull();
  expect(container.querySelector('mark')?.textContent?.trim()).toBe('and not c : "d"');
  expect(screen.queryByText(/No matches left/)).toBeNull();
});

it('warns when a level leaves no matches', () => {
  render(<FinetuneLadderCard refinement={{ ...refinement, measured_hit_count: 0 }} baselineHitCount={40} onApply={vi.fn()} />);
  expect(screen.getByText('No matches left in this window. Check it still catches a real case.')).toBeTruthy();
});

it('gives CrowdStrike its own query back when applied', () => {
  const onApply = vi.fn();
  const cs = { ...refinement, cql: '#event_simpleName=X' } as unknown as CrowdStrikeFinetuneRefinement;
  render(<CrowdStrikeFinetuneLadderCard refinement={cs} baselineHitCount={40} onApply={onApply} />);
  expect(screen.getByText('Refined CrowdStrike CQL')).toBeTruthy();
  expect(screen.getByRole('button', { name: /Copy CQL/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /apply/i }));
  expect(onApply).toHaveBeenCalledWith(cs);
});

it('recommends the narrowest level only when the numbers cannot decide', () => {
  const levels = [{ level: 2, measured_hit_count: 4 }, { level: 1, measured_hit_count: 4 }];
  const { rerender, container } = render(<SameResultNote refinements={levels} />);
  expect(screen.getByText(/Level 1 changes the least/)).toBeTruthy();
  rerender(<SameResultNote refinements={[{ level: 1, measured_hit_count: 4 }, { level: 2, measured_hit_count: 1 }]} />);
  expect(container.textContent).toBe('');
});

it('loads the steps of an unfinished run on request, and says when it cannot', async () => {
  const load = vi.fn().mockRejectedValueOnce(new Error('APIError 500 req_1'))
    .mockResolvedValue({ timeline: [{ kind: 'message' }], queryCount: 1 });
  render(<FinetuneRunFindings timedOut cancelled={false} load={load}>{() => <p>the steps</p>}</FinetuneRunFindings>);
  expect(screen.getByText(/The AI ran out of time/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Show what it found' }));
  expect((await screen.findByRole('alert')).textContent).toBe('The steps of this run could not be loaded.');
  fireEvent.click(screen.getByRole('button', { name: 'Show what it found' }));
  expect(await screen.findByText('the steps')).toBeTruthy();
});
