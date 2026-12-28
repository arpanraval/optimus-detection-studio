// supabase/functions/threat-research-orchestrator/lib/__tests__/resume.test.ts
//
// Which steps of a session start again when it is resumed, and which are removed so that the queue creates them anew.

import { describe, it, expect } from 'vitest';
import { planResume, type ResumeJob } from '../resume.ts';
import type { ThreatResearchTree } from '../types.ts';

/** A job called `phase` or `phase:behaviour_id`; that name is also its id. */
const job = (id: string, status = 'completed'): ResumeJob => {
  const [phase, behaviour_id = null] = id.split(':');
  return { id, phase, behaviour_id, status };
};
const tree = (qa_error: string | null = null) => ({
  behaviours: [{ id: 'b1', opportunities: [
    { id: 'o1', detection: { id: 'd_o1', qa_error } }, { id: 'o2', detection: { id: 'd_o2', qa_error: null } },
  ] }],
}) as unknown as ThreatResearchTree;

/** The plan, with ids in place of whole jobs. */
const plan = (status: string, jobs: ResumeJob[], sessionTree: ThreatResearchTree | null = tree()) => {
  const { restart, remove } = planResume(status, jobs, sessionTree);
  return { restart: restart.map(({ id }) => id), remove };
};

describe('planResume', () => {
  it('restarts every failed job, and nothing else', () => {
    expect(plan('cancelled', [
      job('research'), job('detection:b1/o1', 'failed'), job('detection:b1/o2', 'pending'),
      job('siem_test:b1/o2', 'failed'),
    ]).restart).toEqual(['detection:b1/o1', 'siem_test:b1/o2']);
  });

  it('also restarts detections that ended without a query in a failed session', () => {
    expect(plan('failed', [
      job('detection:b1/o1'), job('detection:b1/o2'), job('siem_test:b1/o1'), job('finalise'),
    ], tree('engineer_failed'))).toEqual({ restart: ['detection:b1/o1'], remove: ['finalise'] });
  });

  it.each(['cancelled', 'partial', 'completed'])('does not restart those detections in a %s session', status => {
    expect(plan(status, [job('detection:b1/o1'), job('finalise')], tree('engineer_failed')))
      .toEqual({ restart: [], remove: [] });
  });

  it('copes with a detection job that is not in the tree', () => {
    const jobs = [job('detection'), job('detection:b9/o9')];
    expect(plan('failed', jobs)).toEqual({ restart: [], remove: [] });
    expect(plan('failed', jobs, null)).toEqual({ restart: [], remove: [] });
  });

  it.each(['completed', 'failed'])('removes a %s finalise when another job starts again', status => {
    expect(plan('failed', [job('detection:b1/o1', 'failed'), job('finalise', status)]))
      .toEqual({ restart: ['detection:b1/o1'], remove: ['finalise'] });
  });

  it('restarts a finalise that is the only failed job', () => {
    expect(plan('failed', [job('detection:b1/o1'), job('finalise', 'failed')]))
      .toEqual({ restart: ['finalise'], remove: [] });
  });

  it.each([
    ['research', ['attack_research', 'opportunity_planning', 'detection', 'qa', 'siem_test', 'finalise']],
    ['attack_research:b1', ['opportunity_planning', 'detection', 'qa', 'siem_test', 'finalise']],
    ['opportunity_planning', ['detection', 'qa', 'siem_test', 'finalise']],
  ])('removes every phase after a failed %s when the session had finalised as failed', (failed, remove) => {
    expect(plan('failed', [job(failed, 'failed'), job('detection:b1/o1', 'failed'), job('finalise')]))
      .toEqual({ restart: [failed], remove });
  });

  it('starts from the earliest failed phase and keeps the failed jobs of that phase', () => {
    expect(plan('failed', [
      job('opportunity_planning', 'failed'), job('attack_research:b1', 'failed'), job('attack_research:b2', 'failed'),
      job('attack_research:b3'), job('finalise'),
    ])).toEqual({
      restart: ['attack_research:b1', 'attack_research:b2'],
      remove: ['opportunity_planning', 'detection', 'qa', 'siem_test', 'finalise'],
    });
  });

  it.each([
    ['a cancelled session', 'cancelled', [job('finalise')]],
    ['a session that never finalised', 'failed', []],
  ])('keeps the later phases of %s', (_name, status, finalise) => {
    expect(plan(status, [job('attack_research:b1', 'failed'), job('detection:b1/o1', 'failed'), ...finalise]))
      .toEqual({ restart: ['attack_research:b1', 'detection:b1/o1'], remove: ['finalise'] });
  });

  it('plans nothing when no job failed', () => {
    expect(plan('failed', [job('detection:b1/o1'), job('finalise')])).toEqual({ restart: [], remove: [] });
  });
});
