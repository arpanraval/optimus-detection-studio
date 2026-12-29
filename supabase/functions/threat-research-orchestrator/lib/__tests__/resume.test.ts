// supabase/functions/threat-research-orchestrator/lib/__tests__/resume.test.ts
//
// Which steps of a session start again when it is resumed, and which are removed so that the queue creates them anew.

import { describe, it, expect } from 'vitest';
import { planResume, type ResumeJob } from '../resume.ts';
import type { GeneratedDetection, ThreatResearchTree } from '../types.ts';

/** A job called `phase` or `phase:behaviour_id`; that name is also its id. */
const job = (id: string, status = 'completed'): ResumeJob => {
  const [phase, behaviour_id = null] = id.split(':');
  return { id, phase, behaviour_id, status };
};
const tree = (qa_error: string | null = null, secondDetection: Partial<GeneratedDetection> = {}) => ({
  behaviours: [{ id: 'b1', opportunities: [
    { id: 'o1', detection: { id: 'd_o1', query: '', qa_error } },
    { id: 'o2', detection: { id: 'd_o2', query: '', qa_error: null, ...secondDetection } },
  ] }],
}) as unknown as ThreatResearchTree;

/** The plan, with ids in place of whole jobs, and `addFinalise` only when it is set. */
const plan = (status: string, jobs: ResumeJob[], sessionTree: ThreatResearchTree | null = tree()) => {
  const { restart, remove, addFinalise } = planResume(status, jobs, sessionTree);
  return { restart: restart.map(({ id }) => id), remove, ...(addFinalise && { addFinalise }) };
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

  describe.each(['pending', 'running'])('while another job is %s', active => {
    const jobs = [job('detection:b1/o1'), job('siem_test:b1/o1', active)];

    it.each(['failed', 'cancelled'])('removes the finalise of a %s session, which will run again', status => {
      expect(plan(status, [...jobs, job('finalise')])).toEqual({ restart: [], remove: ['finalise'] });
      expect(plan(status, [...jobs, job('finalise', 'failed')])).toEqual({ restart: [], remove: ['finalise'] });
    });

    it.each(['completed', 'partial'])('keeps the finalise of a %s session, which stays as it is', status => {
      expect(plan(status, [...jobs, job('finalise')])).toEqual({ restart: [], remove: [] });
    });
  });

  it.each(['failed', 'cancelled'])('leaves a waiting finalise of a %s session alone', status => {
    expect(plan(status, [job('detection:b1/o1'), job('finalise', 'pending')])).toEqual({ restart: [], remove: [] });
  });

  describe.each(['failed', 'cancelled', 'partial'])('a failed planning step in a %s session', status => {
    const LATER = {
      preflight: [
        'research', 'attack_research', 'opportunity_planning', 'detection', 'qa', 'siem_test', 'finalise',
      ],
      research: ['attack_research', 'opportunity_planning', 'detection', 'qa', 'siem_test', 'finalise'],
      attack_research: ['opportunity_planning', 'detection', 'qa', 'siem_test', 'finalise'],
      opportunity_planning: ['detection', 'qa', 'siem_test', 'finalise'],
    };
    const steps = Object.entries(LATER);

    it.each(steps)('%s: removes every later phase when no query was written', (phase, remove) => {
      const jobs = [job(phase, 'failed'), ...remove.map(later => job(later, 'failed'))];
      expect(plan(status, jobs)).toEqual({ restart: [phase], remove });
      expect(plan(status, jobs.slice(0, 2))).toEqual({ restart: [phase], remove }); // it never finalised
    });

    it.each(steps)('%s: is left alone when a query was written', (phase, [next]) => {
      const jobs = [job(phase, 'failed'), job(next)];
      for (const kept of [{ query: 'SigninLogs' }, { query: '', saved_detection_id: 'lib-1' }]) {
        expect(plan(status, jobs, tree(null, kept))).toEqual({ restart: [], remove: [] });
      }
      expect(plan(status, jobs, tree(null, { query: ' \n' }))).toMatchObject({ restart: [phase] });
    });

    it.each(steps)('%s: is left alone while a later phase still runs', (phase, later) => {
      const jobs = [job(phase, 'failed'), job(later[0]), job(later.at(-2)!, 'running')];
      expect(plan(status, jobs)).toEqual({ restart: [], remove: status === 'partial' ? [] : ['finalise'] });
    });

    it.each(steps)('%s: only starts again when the next phase has no jobs', phase => {
      expect(plan(status, [job(phase, 'failed')])).toEqual({ restart: [phase], remove: ['finalise'] });
    });
  });

  it('starts from the earliest failed phase and keeps the failed jobs of that phase', () => {
    expect(plan('failed', [
      job('opportunity_planning', 'failed'), job('attack_research:b1', 'failed'), job('attack_research:b2', 'failed'),
      job('attack_research:b3'), job('detection:b1/o1'),
    ])).toEqual({
      restart: ['attack_research:b1', 'attack_research:b2'],
      remove: ['opportunity_planning', 'detection', 'qa', 'siem_test', 'finalise'],
    });
  });

  it('still restarts the other failed jobs when a query was written', () => {
    const jobs = [job('attack_research:b1', 'failed'), job('opportunity_planning'), job('detection:b1/o1')];
    const written = tree(null, { query: 'SigninLogs' });
    expect(plan('failed', [...jobs, job('detection:b1/o2', 'failed'), job('finalise', 'failed')], written))
      .toEqual({ restart: ['detection:b1/o2'], remove: ['finalise'] });
    expect(plan('failed', [...jobs, job('finalise', 'failed')], written))
      .toEqual({ restart: ['finalise'], remove: [] });
  });

  describe('with jobs of the old QA step, which no worker handles any more', () => {
    const written = tree(null, { query: 'SigninLogs' });
    const planOld = (status: string, ...jobs: ResumeJob[]) => plan(status, [job('detection:b1/o1'), ...jobs], written);

    describe.each(['failed', 'cancelled'])('in a %s session', status => {
      it.each(['failed', 'pending', 'running'])('goes on to the end when only QA is left (%s)', qa => {
        const jobs = [job('qa:b1/o1', qa), job('qa:b1/o2')];
        expect(planOld(status, ...jobs)).toEqual({ restart: [], remove: ['qa'], addFinalise: true });
        for (const end of ['completed', 'failed']) {
          expect(planOld(status, ...jobs, job('finalise', end))).toEqual({ restart: ['finalise'], remove: ['qa'] });
        }
        expect(planOld(status, ...jobs, job('finalise', 'pending'))).toEqual({ restart: [], remove: ['qa'] });
      });

      it('removes them when another job starts again or still waits', () => {
        expect(planOld(status, job('qa:b1/o1', 'failed'), job('detection:b1/o2', 'failed')))
          .toEqual({ restart: ['detection:b1/o2'], remove: ['qa', 'finalise'] });
        expect(planOld(status, job('qa:b1/o1', 'failed'), job('detection:b1/o2', 'pending')))
          .toEqual({ restart: [], remove: ['qa', 'finalise'] });
        expect(planOld(status, job('qa:b1/o1'), job('finalise', 'failed')))
          .toEqual({ restart: ['finalise'], remove: ['qa'] });
      });

      it('leaves completed ones alone when there is nothing else to do', () => {
        expect(planOld(status, job('qa:b1/o1'), job('finalise'))).toEqual({ restart: [], remove: [] });
      });
    });

    it.each(['completed', 'partial'])('leaves a %s session as it is', status => {
      expect(planOld(status, job('qa:b1/o1', 'failed'), job('finalise'))).toEqual({ restart: [], remove: [] });
    });
  });

  it('plans nothing when no job failed', () => {
    expect(plan('failed', [job('detection:b1/o1'), job('finalise')])).toEqual({ restart: [], remove: [] });
  });
});
