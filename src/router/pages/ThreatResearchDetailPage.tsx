import { PagePending } from '@/components/ui/PagePending';
import { LoadingStatus } from '@/components/ui/LoadingStatus';
import { LoadError } from '@/components/ui/LoadError';
import React, { useState, useMemo } from 'react';
import { Navigate, useParams, useNavigate } from 'react-router-dom';
import { Icon } from '../../components/Icon';
import { Button } from '../../components/ui/Button';
import { useToast } from '../../hooks/useToast';
import { useThreatResearchSession } from '../../hooks/useThreatResearchSession';
import { useThreatResearchEvents } from '../../hooks/useThreatResearchEvents';
import { useSiemConnections } from '../../hooks/useSiemConnections';
import { useSiemTestBatch } from '../../hooks/useSiemTestBatch';
import { useThreatResearchJobs } from '../../hooks/useThreatResearchJobs';
import type { LeafJobState } from '../../hooks/useThreatResearchJobs';
import { cancelThreatResearch, resumeFailedSession, retryDetectionLeaf } from '../../lib/threatResearchService';
import { summariseSiemTests } from '../../lib/siemTestSummary';
import type { SiemTestGroup } from '../../lib/siemTestSummary';
import { ResearchHeader } from '../../components/threat-research/ResearchHeader';
import type { ResearchView } from '../../components/threat-research/ResearchHeader';
import { ResearchCanvas } from '../../components/threat-research/ResearchCanvas';
import { ResearchList } from '../../components/threat-research/ResearchList';
import { ResearchDossier } from '../../components/threat-research/ResearchDossier';
import { ResearchActivityConsole } from '../../components/threat-research/ResearchActivityConsole';
import { DetectionLeafCard } from '../../components/threat-research/DetectionLeafCard';
import { SiemTestBar } from '../../components/threat-research/SiemTestBar';
import { countNotGenerated, currentStatus } from '../../components/threat-research/shared';
import { ConfirmDialog } from '../../components/ui/ConfirmDialog';
import { ROUTES } from '../routes';
import { usePermissions } from '../../context/PermissionsContext';
import type { IconName } from '../../components/Icon';

/** Behaviour ids with an agent currently working on them, derived from the
 *  jobs table (authoritative). The previous events-derived implementation
 *  short-circuited on any historical session_failed event — which meant
 *  after resume_session flipped the session back to running, the UI showed
 *  zero active workers forever, even while real workers were emitting
 *  qa_refinement_started and agent_started events in real time.
 *
 *  A behaviour is "active" if any of its composite leaves (b1/o1, b1/o2,
 *  ...) has a detection, qa or siem_test job in `running` status. We also fold in the
 *  attack_research phase, which is keyed off the bare behaviour id. */
function deriveActiveBehaviourIds(
  byLeaf: ReadonlyMap<string, LeafJobState>,
  attackResearchActive: ReadonlySet<string>,
): Set<string> {
  const active = new Set<string>(attackResearchActive);
  for (const [composite, leaf] of byLeaf) {
    if ([leaf.detection_status, leaf.qa_status, leaf.siem_test_status].includes('running')) {
      const slash = composite.indexOf('/');
      if (slash >= 0) active.add(composite.slice(0, slash));
    }
  }
  return active;
}

export function ThreatResearchDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { showToast } = useToast();
  const { hasRole, isLoading: permissionsLoading, userId } = usePermissions();
  // refetch is owned by the hook now — calling it triggers an immediate
  // refetch and keeps the hook's session as the single source of truth.
  // The previous overrideSession lift-to-parent pattern permanently masked
  // realtime updates after any mutation; replaced.
  const { session, loading, error, refetch } = useThreatResearchSession(id ?? null);
  const events = useThreatResearchEvents(id ?? null);
  const jobs = useThreatResearchJobs(id ?? null);
  const connections = useSiemConnections(userId);
  const activeBehaviourIds = useMemo(
    () => deriveActiveBehaviourIds(jobs.byLeaf, jobs.attackResearchActive),
    [jobs.byLeaf, jobs.attackResearchActive],
  );
  const [view, setView] = useState<ResearchView>('canvas');
  const [activityOpen, setActivityOpen] = useState(false);
  const [confirmReplan, setConfirmReplan] = useState(false);
  // Behaviour and opportunity ids such as b1/o1 occur in every session.
  const [selected, setSelected] = useState<{
    sessionId: string; behaviourId: string; opportunityId: string;
  } | null>(null);

  /** The group of SIEM tests that the list shows. */
  const [siemTestFilter, setSiemTestFilter] = useState<{ sessionId: string; group: SiemTestGroup } | null>(null);

  const reloadSessionAndJobs = () => {
    void refetch();
    void jobs.refetch();
  };

  // Only a finished session can be tested; a job that a cancelled one left in the queue never runs.
  const finishedSession = session && ['completed', 'partial', 'failed'].includes(session.status) ? session : null;
  // An owner can open the research of other users, but the server tests only the user's own.
  const isOwnSession = session?.user_id === userId;
  const siemTests = useMemo(() => {
    const summary = finishedSession
      && summariseSiemTests(finishedSession, jobs.byLeaf, isOwnSession ? connections : null);
    return summary && !isOwnSession ? { ...summary, untestedIds: [] } : summary;
  }, [finishedSession, jobs.byLeaf, connections, isOwnSession]);
  const siemTestBatch = useSiemTestBatch({
    session: finishedSession,
    testingIds: siemTests?.testingIds ?? [],
    jobs: jobs.byLeaf,
    onRefresh: reloadSessionAndJobs,
  });

  // One derivation for both banner placements. They were duplicated, and each
  // handled exactly 'failed' and 'cancelled' — so a 'partial' session rendered
  // NO outcome at all: the run ended, produced usable detections plus some
  // needing review, and the page said nothing. Deriving once means a new
  // terminal state cannot be handled in one place and silently dropped in the
  // other.
  const outcome = useMemo((): {
    label: string;
    detail: string;
    icon: IconName;
    tone: string;
    canResume: boolean;
    resumeLabel: string;
  } | null => {
    switch (session ? currentStatus(session) : undefined) {
      case 'failed':
        return {
          label: 'Failed.',
          detail: session.failure_reason ?? 'no reason',
          icon: 'alert-triangle',
          tone: 'text-error',
          canResume: true,
          resumeLabel: 'Resume from failures',
        };
      case 'cancelled':
        return {
          label: 'Cancelled.',
          detail: session.failure_reason ?? 'no reason',
          icon: 'x-circle',
          tone: 'text-on-surface-variant',
          canResume: true,
          resumeLabel: 'Resume',
        };
      case 'partial': {
        // Counted now, not read from failure_reason: that text dates from the end of the run, and a detection
        // that failed then can have been generated since.
        const { total, missing } = countNotGenerated(session!);
        // Deliberately not styled as an error. The session did its job; some
        // of the output needs a human before it can ship, and saying so is the
        // point of the state existing.
        return {
          label: 'Finished — some detections need review.',
          detail: `${missing} of ${total} detections could not be generated.`,
          icon: 'alert-circle',
          // text-tertiary, not text-error: this is an outcome needing
          // attention, not a fault. (There is no `warning` token in the M3
          // palette this app uses — tertiary is the attention colour.)
          tone: 'text-tertiary',
          canResume: false,
          resumeLabel: 'Resume',
        };
      }
      default:
        return null;
    }
  }, [session]);

  if (permissionsLoading) return <PagePending layout="detail" />;
  if (!hasRole('owner')) return <Navigate to="/" replace />;

  if (loading && !session) {
    return <PagePending layout="detail" />;
  }
  if (error && !session) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-on-error">
        <Icon name="alert-triangle" size={16} className="mr-2" />
        {error}
      </div>
    );
  }
  if (!session) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3">
        <div className="text-sm text-on-surface-variant">Session not found.</div>
        <Button onClick={() => navigate(ROUTES.RESEARCH)}>Back to Research</Button>
      </div>
    );
  }

  async function handleCancel() {
    if (!session) return;
    try {
      await cancelThreatResearch(session.id);
      showToast('info', 'Cancelling session…');
    } catch (e) {
      showToast('error', e instanceof Error ? e.message : 'Cancel failed');
    }
  }

  /** When the planner did not run, resuming plans again from scratch: every detection of the session is dropped
   *  and written anew. The user confirms that first. */
  function handleResume() {
    const rewrites = session?.tree?.planner_status === 'degraded'
      && session.tree.behaviours.some(b => b.opportunities.length > 0);
    if (rewrites) setConfirmReplan(true);
    else void resumeSession();
  }

  async function resumeSession() {
    if (!session) return;
    setConfirmReplan(false);
    try {
      const { retried, planner_reset } = await resumeFailedSession(session.id);
      const resumed = retried > 0
        ? `Restarted ${retried} failed step${retried === 1 ? '' : 's'}`
        : 'Nothing to resume';
      showToast('success', planner_reset > 0 ? 'Planning started again' : resumed);
      await refetch();
    } catch (e) {
      showToast('error', e instanceof Error ? e.message : 'Resume failed');
    }
  }

  /** Per-leaf retry. `compositeId` is always "{behaviour}/{opportunity}" — the
   *  orchestrator rejects a bare behaviour id with a 400, because the detection
   *  job it enqueues is scoped to one opportunity. Behaviours with no
   *  opportunities use handleResume instead. */
  async function handleRetryLeaf(compositeId: string) {
    if (!session) return;
    try {
      await retryDetectionLeaf(session.id, compositeId);
      showToast('info', 'Retry queued');
      await refetch();
    } catch (e) {
      showToast('error', e instanceof Error ? e.message : 'Retry failed');
    }
  }

  // Tree may be missing for a brief window between row-insert and the
  // orchestrator's first persistTree() write. Treat as empty-shape so the
  // page can render the "in progress" banner without crashing.
  const tree = session.tree ?? { subject: null, preflight: null, behaviours: [], open_questions: [] };

  // Looked up in the current tree, so the open card follows every reload. A re-run of the planner can reuse an id for
  // another opportunity, so a card whose detection is gone closes for good.
  const selectedBehaviour = selected?.sessionId === session.id
    ? tree.behaviours.find(b => b.id === selected.behaviourId) : undefined;
  const selectedOpportunity = selectedBehaviour?.opportunities.find(o => o.id === selected?.opportunityId);
  if (selected && session.tree && !selectedOpportunity) setSelected(null);

  const inProgress = session.status === 'pending' || session.status === 'running';

  function showSiemTests(group: SiemTestGroup) {
    if (!session) return;
    setSiemTestFilter({ sessionId: session.id, group });
    setView('list');
  }

  return (
    <div className="flex h-full flex-col">
      {loading && <LoadingStatus label="Updating research…" />}
      {error && <LoadError label={error} onRetry={refetch} />}
      <ResearchHeader session={session} view={view} onViewChange={setView} currentPhase={jobs.currentPhase} />

      {/* Planner-degraded banner. ext-amber wash matches the design
          system's Warning / Medium-severity treatment. */}
      {tree.planner_status === 'degraded' && (
        <div className="flex items-center gap-3 border-b border-ext-amber/30 bg-ext-amber/10 px-6 py-3">
          <Icon name="alert-triangle" size={16} className="flex-shrink-0 text-ext-amber" />
          <div className="min-w-0 flex-1 text-sm text-on-surface">
            <span className="font-semibold">Opportunity Planner did not run.</span>{' '}
            <span className="text-on-surface-variant">
              Detections were generated 1:1 per behaviour without canonical clustering, so this output may contain near-duplicate detections. Running the planner again rewrites all of them.
            </span>
          </div>
          <Button variant="outlined" color="primary" size="sm" onClick={handleResume}>
            Re-run planner
          </Button>
        </div>
      )}

      <ConfirmDialog
        isOpen={confirmReplan}
        onClose={() => setConfirmReplan(false)}
        onConfirm={resumeSession}
        title="Plan and rewrite all detections?"
        message={`All ${countNotGenerated(session).total} detections in this research are removed and written again, including their fixes and SIEM test results. This uses AI credit and cannot be undone. Detections you saved to the library stay there.`}
        confirmLabel="Rewrite detections"
        variant="warning"
      />

      {siemTests && (
        <SiemTestBar
          summary={siemTests}
          progress={siemTestBatch.progress}
          onTest={siemTestBatch.start}
          onShow={showSiemTests}
        />
      )}

      {/* List and Research views: inline status banner row — full width,
          no overlap. Canvas gets its own floating chrome below instead.
          Research previously had NO status chrome at all — a user parked
          there during a live run had no Cancel/Resume affordance and no
          progress signal. */}
      {(view === 'list' || view === 'research') && (inProgress || outcome) && (
        <div className="flex flex-wrap items-center gap-2 border-b border-outline-variant bg-surface px-6 py-3">
          {inProgress && (
            <div className="inline-flex items-center gap-2 rounded-full border border-outline-variant bg-surface-container px-3 py-1 text-sm text-on-surface">
              <span className="relative flex h-2 w-2">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-primary opacity-75" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-primary" />
              </span>
              Research in progress
              <Button variant="text" color="surface" size="sm" onClick={handleCancel}>Cancel</Button>
            </div>
          )}
          {outcome && (
            <div className="inline-flex items-center gap-2 rounded-full border border-outline-variant bg-surface-container px-3 py-1 text-sm">
              <Icon name={outcome.icon} size={14} className={`flex-shrink-0 ${outcome.tone}`} />
              <span className="text-on-surface">
                <span className="font-medium">{outcome.label}</span>{' '}
                <span className="text-on-surface-variant">{outcome.detail}</span>
              </span>
              {outcome.canResume && (
                <Button variant="tonal" color="primary" size="sm" onClick={handleResume}>Resume</Button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Canvas / list area. Activity console is overlaid (absolute) so it
          slides in over the canvas without resizing the layout. Clipped, or the
          closed panel makes the page scroll sideways. */}
      <div className="relative flex min-h-0 flex-1 overflow-clip">
        {view === 'canvas' ? (
          <>
            <ResearchCanvas
              tree={tree}
              status={session.status}
              activeBehaviourIds={activeBehaviourIds}
              onLeafClick={(b, o) => setSelected({ sessionId: session.id, behaviourId: b.id, opportunityId: o.id })}
            />

            {/* Floating chrome stack — ONLY on the canvas view. */}
            <div className="pointer-events-none absolute left-3 top-3 z-10 flex max-w-[560px] flex-col gap-2">
              {inProgress && (
                <div className="pointer-events-auto inline-flex items-center gap-3 rounded-2xl border border-outline-variant bg-surface px-4 py-2 shadow-sm">
                  <span className="relative flex h-2 w-2">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-primary opacity-75" />
                    <span className="relative inline-flex h-2 w-2 rounded-full bg-primary" />
                  </span>
                  <span className="text-sm text-on-surface">Research in progress</span>
                  <Button variant="text" color="surface" size="sm" onClick={handleCancel}>Cancel</Button>
                </div>
              )}
              {outcome && (
                <div className="pointer-events-auto flex items-center gap-3 rounded-2xl border border-outline-variant bg-surface px-4 py-2 shadow-sm">
                  <Icon name={outcome.icon} size={14} className={`flex-shrink-0 ${outcome.tone}`} />
                  <span className="text-sm text-on-surface">
                    <span className="font-medium">{outcome.label}</span>{' '}
                    <span className="text-on-surface-variant">{outcome.detail}</span>
                  </span>
                  {outcome.canResume && (
                    <Button variant="tonal" color="primary" size="sm" onClick={handleResume}>
                      {outcome.resumeLabel}
                    </Button>
                  )}
                </div>
              )}
            </div>

            <ResearchActivityConsole
              events={events}
              open={activityOpen}
              onToggle={() => setActivityOpen(o => !o)}
            />
          </>
        ) : view === 'research' ? (
          <ResearchDossier tree={tree} />
        ) : (
          <ResearchList
            session={session}
            tree={tree}
            activeBehaviourIds={activeBehaviourIds}
            jobsByLeaf={jobs.byLeaf}
            sessionFailed={session.status === 'failed'}
            onLeafClick={(b, o) => setSelected({ sessionId: session.id, behaviourId: b.id, opportunityId: o.id })}
            onRetryLeaf={handleRetryLeaf}
            onResumeSession={handleResume}
            onTest={isOwnSession ? siemTestBatch.start : undefined}
            onMutated={refetch}
            siemTestFilter={siemTestFilter?.sessionId === session.id ? siemTestFilter.group : null}
            onClearFilter={() => setSiemTestFilter(null)}
          />
        )}

        {selectedBehaviour && selectedOpportunity && (
          <DetectionLeafCard
            key={`${session.id}/${selectedBehaviour.id}/${selectedOpportunity.id}`}
            session={session}
            behaviour={selectedBehaviour}
            opportunity={selectedOpportunity}
            siemTestJobStatus={jobs.byLeaf.get(`${selectedBehaviour.id}/${selectedOpportunity.id}`)?.siem_test_status}
            connections={connections}
            canTest={isOwnSession}
            onClose={() => setSelected(null)}
            onMutated={reloadSessionAndJobs}
          />
        )}
      </div>
    </div>
  );
}

export default ThreatResearchDetailPage;
