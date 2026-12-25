import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { BulkActionBar } from '../BulkActionBar';
import { LIBRARY_PRODUCTION } from '../../../constants/library';

afterEach(cleanup);

const renderBar = () =>
  render(
    <BulkActionBar
      selectedCount={1}
      selectedIds={['a']}
      totalCount={1}
      libraryType={LIBRARY_PRODUCTION}
      onClearSelection={vi.fn()}
      onSelectAll={vi.fn()}
      onDelete={vi.fn()}
    />,
  );

it('sits in the page flow, so the library can dock it at the end of the list', () => {
  renderBar();
  expect(screen.getByLabelText('Bulk detection actions').className).not.toMatch(/\bfixed\b/);
});

it('opens the delete confirmation outside the bar, so it covers the whole page', async () => {
  const { container } = renderBar();
  fireEvent.click(screen.getByRole('button', { name: 'More bulk actions' }));
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  const title = await screen.findByText('Delete 1 detection?');
  expect(container.contains(title)).toBe(false);
});
