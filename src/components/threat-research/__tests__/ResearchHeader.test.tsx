import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import type { ThreatResearchSession } from '@/types/threatResearch';
import type { JobPhase } from '@/hooks/useThreatResearchJobs';
import { ResearchHeader } from '../ResearchHeader';

const session = { status: 'running', input_text: 'LSASS dumping', tree: { subject: null } } as ThreatResearchSession;

const header = (currentPhase: JobPhase, view: 'canvas' | 'list' = 'canvas') => (
  <MemoryRouter>
    <ResearchHeader session={session} view={view} onViewChange={vi.fn()} currentPhase={currentPhase} />
  </MemoryRouter>
);

it.each<[JobPhase, string]>([
  ['detection', 'Phase 5/7 · Writing detections'],
  ['siem_test', 'Phase 6/7 · Testing in your SIEM'],
  ['finalise', 'Phase 7/7 · Finalising'],
])('names the %s phase', (phase, text) => {
  render(header(phase));
  expect(screen.getByText(text)).toBeTruthy();
});

// Old job rows still have the phase.
it('shows no QA stage', () => {
  render(header('qa'));
  expect(screen.queryByText(/Phase|QA review/)).toBeNull();
  expect(screen.getByRole('heading', { name: 'LSASS dumping' })).toBeTruthy();
});

it('says what the list shows', () => {
  render(header('detection'));
  expect(screen.getByRole('button', { name: 'List' }).title).toBe('Every detection with its state and SIEM test');
});
