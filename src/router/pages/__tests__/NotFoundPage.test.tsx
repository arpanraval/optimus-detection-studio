import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { expect, it } from 'vitest';
import { NotFoundPage } from '../NotFoundPage';

it('names the address and offers the way home', () => {
  render(
    <MemoryRouter initialEntries={['/nowhere']}>
      <Routes><Route path="/" element={<p>dashboard</p>} /><Route path="*" element={<NotFoundPage />} /></Routes>
    </MemoryRouter>,
  );
  expect(screen.getByText('Page not found')).toBeTruthy();
  expect(screen.getByText(/There is no page at \/nowhere/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Go to the dashboard/ }));
  expect(screen.getByText('dashboard')).toBeTruthy();
});
