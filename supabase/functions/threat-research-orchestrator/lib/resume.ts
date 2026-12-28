// supabase/functions/threat-research-orchestrator/lib/resume.ts
//
// Decides which steps of a session start again when the user resumes it. The queue only adds a step that has no rows
// yet, so a finished step that has to happen again must be removed first, or the session would run without an end.

import { findLeaf } from "./orchestrator.ts";
import type { ThreatResearchTree } from "./types.ts";

export interface ResumeJob {
  id: string;
  phase: string;
  behaviour_id: string | null;
  status: string;
}

/** The phases in the order they run. */
const PHASES = [
  'preflight', 'research', 'attack_research', 'opportunity_planning', 'detection', 'qa', 'siem_test', 'finalise',
];
/** Phases up to the plan of which detections to write. The end of each one starts the next. */
const PLANNING_PHASES = PHASES.slice(0, PHASES.indexOf('detection'));

/** A written query, or a rule of the library that is used instead of one. */
const hasQuery = (tree: ThreatResearchTree | null) =>
  tree?.behaviours?.some(behaviour => behaviour.opportunities?.some(({ detection }) =>
    detection?.query?.trim() || detection?.saved_detection_id)) ?? false;

/** `restart` holds the jobs to queue again, `remove` the phases whose rows must be deleted first. */
export function planResume(
  status: string, jobs: ResumeJob[], tree: ThreatResearchTree | null,
): { restart: ResumeJob[]; remove: string[] } {
  // A detection that got no query ends as a completed job, with the failure only in the tree.
  const endedWithoutQuery = (job: ResumeJob) =>
    job.phase === 'detection' && job.status === 'completed' && job.behaviour_id !== null &&
    findLeaf(tree, job.behaviour_id)?.opportunity.detection.qa_error === 'engineer_failed';
  const restart = jobs.filter(job => job.status === 'failed' || (status === 'failed' && endedWithoutQuery(job)));

  // Running one of these again leads nowhere: the phase after it has rows, so the queue does not go on from there.
  const blocked = restart.filter(({ phase }) =>
    PLANNING_PHASES.includes(phase) && jobs.some(job => job.phase === PHASES[PHASES.indexOf(phase) + 1]));
  if (blocked.length > 0) {
    const earliest = Math.min(...blocked.map(job => PHASES.indexOf(job.phase)));
    const remove = PHASES.slice(earliest + 1);
    // A cancelled session can still have a worker, which would go on writing into the new plan.
    const isRunning = jobs.some(job => job.status === 'running' && remove.includes(job.phase));
    // Nothing would be lost, so everything after the earliest of them is made anew.
    if (!hasQuery(tree) && !isRunning) {
      return { restart: restart.filter(job => !remove.includes(job.phase)), remove };
    }
  }

  // The blocked jobs stay failed: planning again would replace the queries or meet that worker. Only the rest restarts.
  const rest = restart.filter(job => !blocked.includes(job));
  // A job that waits or runs already, such as a detection that was just retried, needs a new finalise after it too.
  const runsAgain = status === 'failed' || status === 'cancelled';
  const needsNewEnd = rest.some(job => job.phase !== 'finalise') || (runsAgain &&
    jobs.some(job => job.phase !== 'finalise' && (job.status === 'pending' || job.status === 'running')));
  if (!needsNewEnd) return { restart: rest, remove: [] };
  return { restart: rest.filter(job => job.phase !== 'finalise'), remove: ['finalise'] };
}
