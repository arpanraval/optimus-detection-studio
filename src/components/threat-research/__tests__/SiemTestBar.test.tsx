import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SiemTestProgress } from '@/hooks/useSiemTestBatch';
import type { SiemTestSummary } from '@/lib/siemTestSummary';
import { SiemTestBar } from '../SiemTestBar';

const onTest = vi.fn();
const onShow = vi.fn();
const summary = (over: Partial<SiemTestSummary> = {}): SiemTestSummary => ({
  counts: { passed: 14, query_error: 2, missing_data: 1, not_tested: 3 },
  testingIds: [], untestedIds: ['b1/o1', 'b1/o2', 'b2/o1'], neverTested: false, lines: [], ...over,
});
const bar = (over: Partial<SiemTestSummary> = {}, progress: SiemTestProgress | null = null) => (
  <MemoryRouter>
    <SiemTestBar summary={summary(over)} progress={progress} onTest={onTest} onShow={onShow} />
  </MemoryRouter>
);
const status = () => screen.getByRole('status');
const text = () => screen.getByRole('region', { name: 'SIEM tests' }).textContent;
const buttons = () => screen.queryAllByRole('button').map(b => b.textContent);

beforeEach(() => {
  vi.resetAllMocks();
  onTest.mockResolvedValue(true);
});

describe('the SIEM tests bar', () => {
  it('shows every count and opens the list with it', () => {
    render(bar());
    expect(text()).toBe('SIEM tests14 run·2 rejected·1 data not found·3 not testedTest 3 untested');
    expect(status().textContent).toBe(''); // the counts are not announced again with every step
    for (const name of ['14 run', '2 rejected', '1 data not found', '3 not tested']) {
      fireEvent.click(screen.getByRole('button', { name }));
    }
    expect(onShow.mock.calls).toEqual([['passed'], ['query_error'], ['missing_data'], ['not_tested']]);
  });

  it('leaves out counts that are 0, and the button when nothing can be tested', () => {
    render(bar({ counts: { passed: 1, query_error: 0, missing_data: 0, not_tested: 2 }, untestedIds: [] }));
    expect(text()).toBe('SIEM tests1 run·2 not tested');
    expect(buttons()).toEqual(['1 run', '2 not tested']);
  });

  it('tests what was not tested and moves the focus to the status', () => {
    render(bar());
    fireEvent.click(screen.getByRole('button', { name: 'Test 3 untested' }));
    expect(onTest).toHaveBeenCalledExactlyOnceWith(['b1/o1', 'b1/o2', 'b2/o1']);
    expect(document.activeElement).toBe(status());
  });

  it('offers to test all of a session from before SIEM tests', () => {
    render(bar({ counts: { passed: 0, query_error: 0, missing_data: 0, not_tested: 3 }, neverTested: true }));
    expect(status().textContent).toBe('Not tested yet');
    expect(buttons()).toEqual(['Test all 3']);
  });

  it.each([
    [{ open: 3, total: 3 }, 'Testing 1 of 3…'],
    [{ open: 2, total: 3 }, 'Testing 2 of 3…'],
    [{ open: 0, total: 3 }, 'Testing 3 of 3…'],
    [{ open: 2, total: null }, 'Testing 2 queries…'],
    [{ open: 1, total: null }, 'Testing 1 query…'],
    [{ open: 0, total: null }, 'Testing 1 query…'],
  ])('says how far the tests are (%o)', (progress, label) => {
    render(bar({}, progress));
    expect(status().textContent).toBe(label);
    expect(status().querySelector('.loading-spinner')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Test / })).toBeNull();
    expect(screen.getByRole('button', { name: '2 rejected' })).toBeTruthy();
  });

  it('shows each line as plain text with its link', () => {
    render(bar({
      lines: [
        {
          text: '<b>Defender</b> did not answer.',
          link: { label: 'Check connection', to: '/settings/integrations/i1' },
        },
        { text: 'The query took too long.', link: null },
      ],
    }));
    expect(screen.getByText('<b>Defender</b> did not answer.')).toBeTruthy();
    expect(screen.getByText('The query took too long.')).toBeTruthy();
    expect(screen.getAllByRole('link').map(a => a.getAttribute('href'))).toEqual(['/settings/integrations/i1']);
  });

  it('is hidden when nothing was tested and nothing can be', () => {
    const { container } = render(bar({ neverTested: true, untestedIds: [] }));
    expect(container.textContent).toBe('');
  });
});
