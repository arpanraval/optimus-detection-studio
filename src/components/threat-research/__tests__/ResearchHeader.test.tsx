import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import type { ThreatResearchSession } from '@/types/threatResearch';
import type { JobPhase } from '@/hooks/useThreatResearchJobs';
import { ResearchHeader } from '../ResearchHeader';

const session = { status: 'running', input_text: 'LSASS dumping', tree: { subject: null } } as ThreatResearchSession;

it.each<[JobPhase, string]>([
  ['qa', 'Phase 6/8 · QA review'],
  ['siem_test', 'Phase 7/8 · Testing in your SIEM'],
  ['finalise', 'Phase 8/8 · Finalising'],
])('names the %s phase', (phase, text) => {
  render(
    <MemoryRouter>
      <ResearchHeader session={session} view="canvas" onViewChange={vi.fn()} currentPhase={phase} />
    </MemoryRouter>,
  );
  expect(screen.getByText(text)).toBeTruthy();
});
