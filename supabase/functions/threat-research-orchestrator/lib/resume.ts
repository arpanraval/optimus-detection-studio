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
/** Phases that decide which detections exist. */
const PLANNING_PHASES = ['research', 'attack_research', 'opportunity_planning'];

/** `restart` holds the jobs to queue again, `remove` the phases whose rows must be deleted first. */
export function planResume(
  status: string, jobs: ResumeJob[], tree: ThreatResearchTree | null,
): { restart: ResumeJob[]; remove: string[] } {
  // A detection that got no query ends as a completed job, with the failure only in the tree.
  const endedWithoutQuery = (job: ResumeJob) =>
    job.phase === 'detection' && job.status === 'completed' && job.behaviour_id !== null &&
    findLeaf(tree, job.behaviour_id)?.opportunity.detection.qa_error === 'engineer_failed';
  const restart = jobs.filter(job => job.status === 'failed' || (status === 'failed' && endedWithoutQuery(job)));
  if (restart.every(job => job.phase === 'finalise')) return { restart, remove: [] };

  // A session that finalised as failed kept no query, so everything after the repeated step can be made anew.
  // If finalise itself broke, there can be queries. They are written anew too, because the later phases must be empty
  // for the queue to go on.
  const earliest = PLANNING_PHASES.find(phase => restart.some(job => job.phase === phase));
  const finalised = jobs.some(job => job.phase === 'finalise');
  const remove = status === 'failed' && finalised && earliest
    ? PHASES.slice(PHASES.indexOf(earliest) + 1)
    : ['finalise'];
  return { restart: restart.filter(job => !remove.includes(job.phase)), remove };
}
