// supabase/functions/threat-research-orchestrator/lib/__tests__/siem-test-entry.test.ts
//
// The HTTP side of SIEM tests: testing detections again, choosing a connection for a new session, and clearing old
// tests when a session is planned again. Also that a retried or resumed session reaches its end.

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { getRegisteredHandler } from '../../../../../vitest.shims/deno-std-http-server.ts';
import { runJob } from '../orchestrator.ts';
import type { ThreatResearchTree } from '../types.ts';
import { makeFakeSupabase, type FakeSupabase, type Row } from './helpers/fake-supabase.ts';

const mocks = vi.hoisted(() => ({
  client: null as unknown, plan: vi.fn(), generate: vi.fn(), testSiemQuery: vi.fn(),
}));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => mocks.client }));
vi.mock('../agents/opportunity-planner.ts', async importOriginal => ({
  ...await importOriginal<object>(), runOpportunityPlanner: mocks.plan,
}));
vi.mock('../agents/attack-researcher.ts', async importOriginal => ({
  ...await importOriginal<object>(), runAttackResearcherForBehaviour: async () => null,
}));
vi.mock('../agents/detection-engineer.ts', async importOriginal => ({
  ...await importOriginal<object>(),
  generateDetectionForOpportunity: mocks.generate, checkLibraryCoverage: async () => null,
}));
vi.mock('../actor-coverage.ts', () => ({ buildActorCoverageSeed: async () => [] }));
vi.mock('../validators/index.ts', () => ({ runDetectionValidators: async () => ({}) }));
vi.mock('../../../_shared/siem-query-test.ts', async importOriginal => ({
  ...await importOriginal<object>(), testSiemQuery: mocks.testSiemQuery,
}));
vi.mock('../../../_shared/defender-hunting.ts', async importOriginal => ({
  ...await importOriginal<object>(), decryptCredentials: async () => ({}),
}));

const LEAF = 'b1/o1';
let db: FakeSupabase;

function connect(session: Row = {}, tables: Record<string, Row[]> = {}): void {
  const detection = { id: 'd_o1', query: 'SigninLogs', qa_error: null, saved_detection_id: 'lib-1' };
  db = makeFakeSupabase({
    threat_research_sessions: [{
      id: 's1', user_id: 'user-1', status: 'completed', failure_reason: null, completed_at: 'before',
      aborted_at: null, abort_reason: null,
      tree: { behaviours: [{ id: 'b1', opportunities: [{ id: 'o1', detection }] }] }, ...session,
    }],
    threat_research_jobs: [],
    profiles: [{ id: 'user-1', role: 'admin', permission_overrides: null }],
    integrations: [
      { id: 'mine', user_id: 'user-1', provider: 'sentinel', status: 'connected' },
      { id: 'offline', user_id: 'user-1', provider: 'sentinel', status: 'error' },
      { id: 'elastic', user_id: 'user-1', provider: 'elastic', status: 'connected' },
      { id: 'theirs', user_id: 'user-2', provider: 'sentinel', status: 'connected' },
    ],
    ...tables,
  });
  mocks.client = db.client;
}

async function post(action: string | null, body: Row) {
  const response = await getRegisteredHandler()!(new Request(
    `https://example.test/${action ? `?action=${action}` : ''}`,
    { method: 'POST', headers: { Authorization: 'Bearer token' }, body: JSON.stringify(body) },
  ));
  return { status: response.status, body: await response.json() };
}

beforeEach(async () => {
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  connect();
  await import('../../index.ts');
});
afterEach(() => vi.restoreAllMocks());

describe('test_leaves', () => {
  const testLeaves = (body: Row = {}) => post('test_leaves', { session_id: 's1', behaviour_ids: [LEAF], ...body });
  const testJob = (id: string, overrides: Row = {}): Row => ({
    id, session_id: 's1', phase: 'siem_test', behaviour_id: LEAF, status: 'completed', attempt_count: 2,
    created_at: '2026-01-01T00:00:00+00:00', ...overrides,
  });
  const queuedJobs = () => db.tables.threat_research_jobs.map(row => [row.behaviour_id, row.status]);
  const dispatches = () => db.rpcCalls.filter(call => call.name === 'threat_research_dispatch_next_in_phase');
  const rateLimitCalls = () => db.rpcCalls.filter(call => call.name === 'upsert_rate_limit');
  const expectNothingQueued = () => {
    expect(db.tables.threat_research_jobs).toEqual([]);
    expect(dispatches()).toEqual([]);
  };
  /** A finished session with one detection per entry, o1 first. */
  const connectLeaves = (detections: Row[], tables: Record<string, Row[]> = {}) => connect({
    tree: { behaviours: [{ id: 'b1', opportunities: detections.map((overrides, i) => ({
      id: `o${i + 1}`, detection: { id: `d_o${i + 1}`, query: 'SigninLogs', ...overrides },
    })) }] },
  }, tables);

  it.each(['completed', 'partial', 'failed'])('queues a test in a %s session and leaves it alone', async status => {
    connect({ status, failure_reason: 'as it was' });
    const before = structuredClone(db.tables.threat_research_sessions);
    expect(await testLeaves()).toEqual({ status: 200, body: { ok: true, queued: [LEAF] } });
    expect(db.tables.threat_research_jobs).toMatchObject([
      { session_id: 's1', phase: 'siem_test', behaviour_id: LEAF, status: 'pending' },
    ]);
    expect(db.tables.threat_research_sessions).toEqual(before);
  });

  it('queues three with one request, starts two and uses the rate limit once', async () => {
    connectLeaves([{}, {}, {}]);
    const behaviour_ids = ['b1/o3', 'b1/o1', 'b1/o2'];
    expect(await testLeaves({ behaviour_ids })).toEqual({ status: 200, body: { ok: true, queued: behaviour_ids } });
    expect(queuedJobs()).toEqual([...behaviour_ids].sort().map(id => [id, 'pending']));
    expect(rateLimitCalls()).toHaveLength(1);
    const dispatch = {
      name: 'threat_research_dispatch_next_in_phase', args: { p_session_id: 's1', p_phase: 'siem_test' },
    };
    expect(dispatches()).toEqual([dispatch, dispatch]);
  });

  it('starts an earlier test over instead of adding a second job', async () => {
    connect({}, { threat_research_jobs: [testJob('old')] });
    expect((await testLeaves()).body).toEqual({ ok: true, queued: [LEAF] });
    expect(db.tables.threat_research_jobs).toMatchObject([{ id: 'old', status: 'pending', attempt_count: 0 }]);
  });

  it('gives every job of a batch the time of the request, also one that is started over', async () => {
    connectLeaves([{}, {}, {}], { threat_research_jobs: [testJob('old')] });
    const before = Date.now();
    await testLeaves({ behaviour_ids: ['b1/o1', 'b1/o2', 'b1/o3'] });
    const times = db.tables.threat_research_jobs.map(row => row.created_at as string);
    expect(times).toHaveLength(3);
    expect(new Set(times).size).toBe(1);
    expect(Date.parse(times[0])).toBeGreaterThanOrEqual(before);
    expect(Date.parse(times[0])).toBeLessThanOrEqual(Date.now());
  });

  it('leaves out what cannot be tested or is being tested already', async () => {
    const running = testJob('running', { behaviour_id: 'b1/o4', status: 'running', started_at: 'then' });
    const otherSession = testJob('other', { session_id: 's2', behaviour_id: 'b1/o1', status: 'running' });
    connectLeaves([{}, { archived: true }, { reused_from_library: true }, {}, {}], {
      threat_research_jobs: [{ ...running }, { ...otherSession }],
    });
    const response = await testLeaves({
      behaviour_ids: ['b1/o9', 'b1/o1', 'b1/o2', 'b1/o3', 'b1/o4', 'b1/o5', 'b1/o1'],
    });
    expect(response).toEqual({ status: 200, body: { ok: true, queued: ['b1/o1', 'b1/o5'] } });
    expect(db.tables.threat_research_jobs).toEqual([
      running, otherSession,
      expect.objectContaining({ session_id: 's1', behaviour_id: 'b1/o1', status: 'pending' }),
      expect.objectContaining({ session_id: 's1', behaviour_id: 'b1/o5', status: 'pending' }),
    ]);
  });

  it.each(['pending', 'running'])('refuses tests that are all already %s, at no cost', async status => {
    const existing = testJob('old', { status, started_at: 'then' });
    connect({}, { threat_research_jobs: [{ ...existing }] });
    expect(await testLeaves()).toEqual({ status: 409, body: { error: 'Already being tested.' } });
    expect(db.tables.threat_research_jobs).toEqual([existing]);
    expect(rateLimitCalls()).toEqual([]);
    expect(dispatches()).toEqual([]);
  });

  it('writes new jobs in one fixed order, so that two batches cannot block each other', async () => {
    connectLeaves([{}, {}, {}]);
    const behaviour_ids = ['b1/o3', 'b1/o1', 'b1/o2'];
    expect((await testLeaves({ behaviour_ids })).body.queued).toEqual(behaviour_ids);
    expect(queuedJobs().map(([id]) => id)).toEqual(['b1/o1', 'b1/o2', 'b1/o3']);
  });

  it.each([
    ['for the first time', []],
    ['again', [testJob('one'), testJob('two', { behaviour_id: 'b1/o2' })]],
    ['partly again', [testJob('one')]],
  ])('queues each of two queries once when two requests test them %s', async (_name, existing) => {
    connectLeaves([{}, {}], { threat_research_jobs: existing });
    const behaviour_ids = ['b1/o1', 'b1/o2'];
    const responses = await Promise.all([testLeaves({ behaviour_ids }), testLeaves({ behaviour_ids })]);
    expect(responses.flatMap(response => response.body.queued ?? []).sort()).toEqual(behaviour_ids);
    expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
    expect(rateLimitCalls()).toHaveLength(2); // both saw them free
    expect(dispatches()).toHaveLength(2); // both from the request that queued them
    expect(queuedJobs()).toEqual(behaviour_ids.map(id => [id, 'pending']));
  });

  it.each([
    ['cancelled', 'This research was cancelled, so its queries cannot be tested.'],
    ['pending', 'This research is still running. Test its queries when it has finished.'],
    ['running', 'This research is still running. Test its queries when it has finished.'],
  ])('refuses a %s session', async (status, error) => {
    connect({ status });
    expect(await testLeaves()).toEqual({ status: 409, body: { error } });
    expectNothingQueued();
  });

  const ids = (count: number) => Array.from({ length: count }, (_, i) => `b1/o${i + 1}`);

  it.each<[string, Row]>([
    ['no session', { session_id: '' }], ['no list', { behaviour_ids: undefined }],
    ['a single id', { behaviour_ids: LEAF }], ['an empty list', { behaviour_ids: [] }],
    ['a bare behaviour id', { behaviour_ids: [LEAF, 'b1'] }], ['an id that is no text', { behaviour_ids: [LEAF, 7] }],
    ['51 ids', { behaviour_ids: ids(51) }],
  ])('refuses %s', async (_name, body) => {
    expect(await testLeaves(body)).toEqual({ status: 400, body: {
      error: 'session_id and 1 to 50 "{behaviour}/{opportunity}" behaviour_ids are required',
    } });
    expectNothingQueued();
  });

  it('counts an id that is listed twice once, and takes 50', async () => {
    connectLeaves(ids(50).map(() => ({})));
    expect((await testLeaves({ behaviour_ids: [...ids(50), LEAF] })).body.queued).toEqual(ids(50));
    expect(db.tables.threat_research_jobs).toHaveLength(50);
  });

  it.each<[string, Row, Row]>([
    ['an unknown session', {}, { session_id: 'nope' }], ["another user's session", { user_id: 'user-2' }, {}],
  ])('refuses %s', async (_name, session, body) => {
    connect(session);
    expect(await testLeaves(body)).toEqual({ status: 404, body: { error: 'Session not found' } });
    expectNothingQueued();
  });

  it.each<[string, Row, string]>([
    ['is unknown', {}, 'b1/o9'], ['has no query of its own', { reused_from_library: true }, LEAF],
    ['was discarded', { archived: true }, LEAF],
  ])('refuses a detection that %s', async (_name, overrides, id) => {
    connectLeaves([overrides]);
    expect(await testLeaves({ behaviour_ids: [id] }))
      .toEqual({ status: 400, body: { error: 'There is no new query to test.' } });
    expectNothingQueued();
  });

  it('refuses a user who may not run queries, before using up the rate limit', async () => {
    connect({}, { profiles: [{ id: 'user-1', role: 'analyst' }] });
    expect(await testLeaves()).toEqual({
      status: 403, body: { error: 'You need permission to sync integrations to test a query.' },
    });
    expect(rateLimitCalls()).toEqual([]);
    expectNothingQueued();
  });

  it('shares the limit of the manual test: 10 in 5 minutes', async () => {
    await testLeaves();
    expect(rateLimitCalls()[0].args).toMatchObject({ p_key: 'user:user-1:preflight', p_max_requests: 10 });

    connect();
    const { rpc } = db.client as unknown as { rpc: (name: string, args: Row) => Promise<unknown> };
    Object.assign(db.client, {
      rpc: async (name: string, args: Row) =>
        name === 'upsert_rate_limit' ? { data: 11, error: null } : rpc(name, args),
    });
    expect(await testLeaves()).toEqual({
      status: 429, body: { error: 'Too many query tests. Wait a few minutes and try again.' },
    });
    expectNothingQueued();
  });

  it('reports jobs that could not be queued', async () => {
    db.failures['upsert threat_research_jobs'] = 'down';
    expect((await testLeaves()).status).toBe(500);
    connect();
    db.failures['select threat_research_jobs'] = 'down';
    expect((await testLeaves()).status).toBe(500);
    expectNothingQueued();
  });

  it('names and starts the tests it did queue when the others could not be added', async () => {
    connectLeaves([{}, {}], { threat_research_jobs: [testJob('old')] });
    db.failures['upsert threat_research_jobs'] = 'down';
    expect(await testLeaves({ behaviour_ids: ['b1/o1', 'b1/o2'] }))
      .toEqual({ status: 200, body: { ok: true, queued: ['b1/o1'] } });
    expect(dispatches()).toHaveLength(2);
  });
});

describe('starting a session with a connection', () => {
  const start = (body: Row) => post(null, { input_text: 'ClickFix', ...body });
  const created = () => db.tables.threat_research_sessions.filter(row => row.id !== 's1');

  it('saves the chosen connection', async () => {
    const response = await start({ siem_platform: 'Microsoft Sentinel', siem_integration_id: 'mine' });
    expect(response.status).toBe(200);
    expect(created()).toMatchObject([{ siem_integration_id: 'mine' }]);
  });

  it.each([undefined, null, ''])('works without one (%s)', async siem_integration_id => {
    expect((await start({ siem_platform: 'Microsoft Sentinel', siem_integration_id })).status).toBe(200);
    expect(created()).toMatchObject([{ siem_integration_id: null }]);
  });

  it.each([
    ["another user's connection", { siem_platform: 'Microsoft Sentinel', siem_integration_id: 'theirs' }],
    ['a connection that is offline', { siem_platform: 'Microsoft Sentinel', siem_integration_id: 'offline' }],
    ['a connection of another platform', { siem_platform: 'Microsoft Sentinel', siem_integration_id: 'elastic' }],
    ['a connection without a platform', { siem_integration_id: 'mine' }],
    ['a value that is not an id', { siem_platform: 'Microsoft Sentinel', siem_integration_id: 7 }],
  ])('refuses %s', async (_name, body) => {
    const response = await start(body);
    expect(response.status).toBe(400);
    expect(response.body.error)
      .toBe('That connection is no longer available. Reopen this window and choose another one.');
    expect(created()).toEqual([]);
  });
});

const PHASES = ['research', 'opportunity_planning', 'detection', 'siem_test', 'finalise'];
const finishedJobs = () => PHASES.map(phase => ({
  id: phase, session_id: 's1', phase, behaviour_id: null, status: 'completed', attempt_count: 1,
}));
const session = () => db.tables.threat_research_sessions[0];
const jobs = () => db.tables.threat_research_jobs;

/** Runs waiting jobs until none is left, as the dispatcher does. Returns the phases in the order they ran. */
async function runQueue(): Promise<unknown[]> {
  const ran: unknown[] = [];
  for (let next; (next = jobs().find(row => row.status === 'pending'));) {
    ran.push(next.phase);
    await runJob(db.client, String(next.id));
  }
  return ran;
}

function planOneOpportunity(): void {
  mocks.plan.mockResolvedValue({ opportunities: [{
    id: 'o1', title: 'O', description: '', primary_behaviour_id: 'b1', source_behaviour_ids: ['b1'],
    observable_chain: [], telemetry: [], mitre_technique_ids: [], tactic: 'execution', variants: [],
    detectability: 'siem', detectability_rationale: '',
  }] });
}

function writeAndPassQueries(): void {
  mocks.generate.mockResolvedValue({
    id: 'd_o1', name: 'D', description: '', query_language: 'KQL', query: 'SigninLogs', mitre_technique_ids: [],
  });
  mocks.testSiemQuery.mockResolvedValue({
    status: 'passed', reason: null, hitCount: 0, countIsMinimum: false, errorMessage: null, errorGuidance: null,
    warnings: [], missingName: null, run: {},
  });
}

/** A session that finalised as failed because its only detection got no query. Every job is completed. */
function connectWithoutQueries(overrides: Row = {}): void {
  const detection = {
    id: 'd_o1', query: '', qa_error: 'engineer_failed', saved_detection_id: null, mitre_technique_ids: [],
  };
  connect({
    status: 'failed', failure_reason: 'as it was', input_text: 'x', siem_integration_id: null,
    environment_snapshot: { siem_platforms: ['Microsoft Sentinel'] },
    tree: {
      planner_status: 'completed', subject: { subject: 'x' }, tactic_summary: [], open_questions: [],
      behaviours: [{
        id: 'b1', title: 'B', tactic: 'execution', mitre_technique_ids: [],
        opportunities: [{
          id: 'o1', title: 'O', source_behaviour_ids: ['b1'], observable_chain: [], telemetry: [],
          mitre_technique_ids: [], detection,
        }],
      }],
    },
    ...overrides,
  }, {
    threat_research_jobs: finishedJobs()
      .filter(({ phase }) => phase !== 'siem_test')
      .map(row => row.phase === 'detection' ? { ...row, behaviour_id: LEAF } : row),
    integration_credentials: [{ integration_id: 'mine', encrypted_data: 'x' }],
  });
}

/** What tr_abort_session leaves behind. While it is set, tr_consume_budget refuses every AI call. */
const ABORTED = { status: 'failed', aborted_at: '2026-12-26T12:00:00+00:00', abort_reason: 'no credit' };

describe('retry_leaf', () => {
  const retryLeaf = () => post('retry_leaf', { session_id: 's1', behaviour_id: LEAF });

  it('takes a failed session to its end after one detection is retried', async () => {
    connectWithoutQueries();
    writeAndPassQueries();
    expect((await retryLeaf()).status).toBe(200);
    expect(session()).toMatchObject({ status: 'running', failure_reason: null, completed_at: null });
    expect(await runQueue()).toEqual(['detection', 'siem_test', 'finalise']);
    expect(session()).toMatchObject({ status: 'completed', completed_at: expect.any(String) });
  });

  it('lets a session that an AI account failure stopped use the AI again', async () => {
    connectWithoutQueries(ABORTED);
    expect((await retryLeaf()).status).toBe(200);
    expect(session()).toMatchObject({ status: 'running', aborted_at: null, abort_reason: null });
  });

  // The workers that still ran at the failure can finalise the session, which replaces its status but not the mark.
  it.each(['partial', 'completed', 'cancelled'])('also in a %s session, which keeps its status', async status => {
    connectWithoutQueries({ ...ABORTED, status });
    expect((await retryLeaf()).status).toBe(200);
    expect(session()).toMatchObject({
      status, failure_reason: 'as it was', completed_at: 'before', aborted_at: null, abort_reason: null,
    });
    expect(jobs().find(row => row.phase === 'detection')).toMatchObject({ status: 'pending' });
  });

  it.each(['failed', 'partial'])('queues nothing in a %s session that cannot use the AI again', async status => {
    connectWithoutQueries({ ...ABORTED, status });
    const before = structuredClone([jobs(), session()]);
    db.failures['update threat_research_sessions'] = 'x';
    expect(await retryLeaf()).toEqual({ status: 500, body: { error: 'Failed to enqueue retry job' } });
    expect([jobs(), session()]).toEqual(before);
    expect(db.rpcCalls).toEqual([]);
  });

  it.each(['completed', 'partial'])('keeps the end of a %s session', async status => {
    connectWithoutQueries({ status });
    writeAndPassQueries();
    expect((await retryLeaf()).status).toBe(200);
    expect(await runQueue()).toEqual(['detection', 'siem_test']);
    expect(session()).toMatchObject({ status, failure_reason: 'as it was', completed_at: 'before' });
  });

  it('changes nothing when the old steps cannot be removed', async () => {
    connectWithoutQueries();
    const before = structuredClone([jobs(), session()]);
    db.failures['delete threat_research_jobs'] = 'x';
    expect(await retryLeaf()).toEqual({ status: 500, body: { error: 'Failed to reset the old steps' } });
    expect([jobs(), session()]).toEqual(before);
  });
});

describe('resume_session', () => {
  const resume = () => post('resume_session', { session_id: 's1' });

  it.each(['completed', 'partial', 'failed', 'cancelled'])(
    'takes a %s session that is planned again to its end', async status => {
      connect({
        status, failure_reason: 'as it was', input_text: 'x', siem_integration_id: null,
        environment_snapshot: { siem_platforms: ['Microsoft Sentinel'] },
        tree: {
          planner_status: 'degraded', subject: { subject: 'x' }, tactic_summary: [], open_questions: [],
          behaviours: [{ id: 'b1', title: 'B', tactic: 'execution', mitre_technique_ids: [], opportunities: [] }],
        },
      }, {
        threat_research_jobs: finishedJobs(),
        integration_credentials: [{ integration_id: 'mine', encrypted_data: 'x' }],
      });
      planOneOpportunity();
      writeAndPassQueries();

      expect((await resume()).body).toMatchObject({ planner_reset: 1 });
      expect(session()).toMatchObject({ status: 'running', failure_reason: null, completed_at: null });

      expect(await runQueue()).toEqual(['opportunity_planning', 'detection', 'siem_test', 'finalise']);
      expect(session()).toMatchObject({ status: 'completed', completed_at: expect.any(String) });
    });

  it.each(['completed', 'partial'])('leaves a %s session alone when there is nothing to plan again', async status => {
    connect({ status }, { threat_research_jobs: finishedJobs() });
    const before = structuredClone(session());
    expect((await resume()).body).toMatchObject({ planner_reset: 0 });
    expect(session()).toEqual(before);
  });

  it('removes old tests when the session is planned again', async () => {
    connect({ status: 'failed', tree: { planner_status: 'degraded', behaviours: [] } }, {
      threat_research_jobs: finishedJobs(),
    });
    expect((await resume()).status).toBe(200);
    expect(db.tables.threat_research_jobs.map(row => row.phase)).toEqual(['research', 'opportunity_planning']);
  });

  it('takes a failed session whose detections all failed to its end', async () => {
    connectWithoutQueries();
    writeAndPassQueries();
    expect((await resume()).body).toMatchObject({ retried: 1, planner_reset: 0 });
    expect(session()).toMatchObject({ status: 'running', failure_reason: null, completed_at: null });
    expect(await runQueue()).toEqual(['detection', 'siem_test', 'finalise']);
    expect(session()).toMatchObject({ status: 'completed', completed_at: expect.any(String) });
  });

  // A detection that throws ends in another way: the worker does not reach the finalise gate, and steps 2b and 3 of
  // threat_research_dispatcher end the session. The fake database does not have those steps.
  it('ends again when the retried detection fails again', async () => {
    connectWithoutQueries();
    mocks.generate.mockResolvedValue(null);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await resume()).body).toMatchObject({ retried: 1 });
      expect(session()).toMatchObject({ status: 'running' });
      expect(await runQueue()).toEqual(['detection', 'finalise']);
      expect(session()).toMatchObject({ status: 'failed', completed_at: expect.any(String) });
    }
  });

  it('plans a failed session again when an earlier step is repeated', async () => {
    connectWithoutQueries();
    Object.assign(jobs().find(row => row.phase === 'opportunity_planning')!, { status: 'failed' });
    planOneOpportunity();
    writeAndPassQueries();
    expect((await resume()).body).toMatchObject({ retried: 1 });
    expect(await runQueue()).toEqual(['opportunity_planning', 'detection', 'siem_test', 'finalise']);
    expect(session()).toMatchObject({ status: 'completed' });
  });

  describe('when the research of an attack step failed and planning went on without it', () => {
    /** The first detection has `query`. A second one, if asked for, got none. */
    const connectWithFailedResearch = (
      status: string, query: string, { finalise = null as string | null, second = false } = {},
    ) => {
      connectWithoutQueries({ status });
      const [behaviour] = (session().tree as ThreatResearchTree).behaviours;
      if (second) behaviour.opportunities.push({ ...structuredClone(behaviour.opportunities[0]), id: 'o2' });
      if (query) Object.assign(behaviour.opportunities[0].detection, { query, qa_error: null });
      const base = { session_id: 's1', status: 'completed', attempt_count: 1 };
      db.tables.threat_research_jobs = [
        ...jobs().filter(row => row.phase !== 'finalise'),
        { ...base, id: 'attack', phase: 'attack_research', behaviour_id: 'b1', status: 'failed' },
        ...(second ? [{ ...base, id: 'second', phase: 'detection', behaviour_id: 'b1/o2', status: 'failed' }] : []),
        ...(finalise ? [{ ...base, id: 'end', phase: 'finalise', behaviour_id: null, status: finalise }] : []),
      ];
      planOneOpportunity();
      writeAndPassQueries();
    };
    const firstQuery = () =>
      (session().tree as ThreatResearchTree).behaviours[0].opportunities[0].detection.query;

    it.each(['cancelled', 'failed'])('plans a %s session without queries again to its end', async status => {
      connectWithFailedResearch(status, '');
      expect((await resume()).body).toMatchObject({ retried: 1 });
      expect(await runQueue())
        .toEqual(['attack_research', 'opportunity_planning', 'detection', 'siem_test', 'finalise']);
      expect(session()).toMatchObject({ status: 'completed' });
    });

    it.each(['cancelled', 'failed'])('leaves a %s session with only written queries as it is', async status => {
      connectWithFailedResearch(status, 'Kept');
      const before = structuredClone([jobs(), session()]);
      expect((await resume()).body).toMatchObject({ retried: 0 });
      expect([jobs(), session()]).toEqual(before);
    });

    it.each(['cancelled', 'failed'])('keeps the queries of a %s session when another one failed', async status => {
      connectWithFailedResearch(status, 'Kept', { second: true });
      expect((await resume()).body).toMatchObject({ retried: 1 });
      expect(await runQueue()).toEqual(['detection', 'siem_test', 'finalise']);
      expect(session()).toMatchObject({ status: 'completed' });
      expect(firstQuery()).toBe('Kept');
    });

    it('waits for a planner that still runs instead of planning again', async () => {
      connectWithFailedResearch('cancelled', '');
      db.tables.threat_research_jobs = jobs().filter(row => row.phase !== 'detection');
      Object.assign(jobs().find(row => row.phase === 'opportunity_planning')!, { status: 'running' });
      expect((await resume()).body).toMatchObject({ retried: 0 });
      expect(jobs()).toContainEqual(expect.objectContaining({ id: 'opportunity_planning', status: 'running' }));
      await runJob(db.client, 'opportunity_planning');
      expect(await runQueue()).toEqual(['detection', 'siem_test', 'finalise']);
      expect(session()).toMatchObject({ status: 'completed' });
    });

    it('keeps the queries when the last step failed too', async () => {
      connectWithFailedResearch('failed', 'Kept', { finalise: 'failed' });
      expect((await resume()).body).toMatchObject({ retried: 1 });
      expect(await runQueue()).toEqual(['finalise']);
      expect(session()).toMatchObject({ status: 'completed' });
      expect(firstQuery()).toBe('Kept');
    });
  });

  it('takes a cancelled session to its end when a detection was retried just before', async () => {
    connectWithoutQueries({ status: 'cancelled' });
    writeAndPassQueries();
    expect((await post('retry_leaf', { session_id: 's1', behaviour_id: LEAF })).status).toBe(200);
    expect((await resume()).body).toMatchObject({ retried: 0 });
    expect(session()).toMatchObject({ status: 'running' });
    expect(await runQueue()).toEqual(['detection', 'siem_test', 'finalise']);
    expect(session()).toMatchObject({ status: 'completed' });
  });

  it('keeps the query of a failed detection job when no new one can be written', async () => {
    connectWithoutQueries();
    const [opportunity] = (session().tree as ThreatResearchTree).behaviours[0].opportunities;
    Object.assign(opportunity.detection, { query: 'Kept', qa_error: null });
    Object.assign(jobs().find(row => row.phase === 'detection')!, { status: 'failed' });
    writeAndPassQueries();
    mocks.generate.mockResolvedValue(null);
    expect((await resume()).body).toMatchObject({ retried: 1 });
    expect(await runQueue()).toEqual(['detection', 'siem_test', 'finalise']);
    expect(session()).toMatchObject({ status: 'completed' });
    const [{ detection }] = (session().tree as ThreatResearchTree).behaviours[0].opportunities;
    expect(detection).toMatchObject({ query: 'Kept', qa_error: null, siem_test: { status: 'passed' } });
  });

  it('counts only the planner when the failed detections are planned again', async () => {
    connectWithoutQueries({ tree: { planner_status: 'degraded', behaviours: [] } });
    Object.assign(jobs().find(row => row.phase === 'detection')!, { status: 'failed' });
    expect((await resume()).body).toMatchObject({ retried: 0, planner_reset: 1 });
    const argsOf = (name: string) => db.rpcCalls.filter(call => call.name === name).map(call => call.args);
    expect(argsOf('tr_bump_caps')).toEqual([{ p_session_id: 's1', p_model_delta: 10, p_tool_delta: 8 }]);
    expect(argsOf('threat_research_dispatch_next_in_phase'))
      .toEqual([{ p_session_id: 's1', p_phase: 'opportunity_planning' }]);
  });

  it('leaves a session alone when nothing can be resumed', async () => {
    connectWithoutQueries({ status: 'cancelled' });
    const before = structuredClone([jobs(), session()]);
    expect((await resume()).body).toMatchObject({ retried: 0, planner_reset: 0 });
    expect([jobs(), session()]).toEqual(before);
  });

  it('still resumes a cancelled session that has a waiting job', async () => {
    connect({ status: 'cancelled' }, {
      threat_research_jobs: [{
        id: 'waiting', session_id: 's1', phase: 'detection', behaviour_id: LEAF, status: 'pending',
      }],
    });
    expect((await resume()).body).toMatchObject({ retried: 0 });
    expect(session()).toMatchObject({ status: 'running', failure_reason: null, completed_at: null });
  });

  it('goes on with a job that a worker closes just before the session runs again', async () => {
    connectWithoutQueries({ status: 'cancelled' });
    writeAndPassQueries();
    const detection = jobs().find(row => row.phase === 'detection')!;
    Object.assign(detection, { status: 'running', attempt_count: 1 });
    db.before['update threat_research_sessions'] = () => {
      if (session().status !== 'cancelled') return;
      Object.assign(detection, { status: 'completed', completed_at: 'x', failure_reason: 'session cancelled' });
    };
    expect((await resume()).status).toBe(200);
    expect(session()).toMatchObject({ status: 'running' });
    expect(detection).toMatchObject({ status: 'pending', attempt_count: 0, completed_at: null, failure_reason: null });
    expect(await runQueue()).toEqual(['detection', 'siem_test', 'finalise']);
    expect(session()).toMatchObject({ status: 'completed' });
  });

  it('lets a session that an AI account failure stopped use the AI again', async () => {
    connectWithoutQueries(ABORTED);
    expect((await resume()).body).toMatchObject({ retried: 1 });
    expect(session()).toMatchObject({ status: 'running', aborted_at: null, abort_reason: null });
  });

  describe('when the session is from before QA was removed', () => {
    /** Two written queries, and these jobs after the detections: [phase, status, behaviour_id]. */
    const connectOld = (status: string, ...rest: [string, string, string?][]) => {
      connectWithoutQueries({ status });
      const [{ opportunities }] = (session().tree as ThreatResearchTree).behaviours;
      Object.assign(opportunities[0].detection, { query: 'Kept 1', qa_error: null });
      opportunities.push({ ...structuredClone(opportunities[0]), id: 'o2' });
      opportunities[1].detection.query = 'Kept 2';
      db.tables.threat_research_jobs = [
        ...jobs().filter(row => row.phase !== 'finalise'),
        ...rest.map(([phase, status, behaviour_id = LEAF], i) => ({
          id: `old-${i}`, session_id: 's1', phase, status, attempt_count: 1,
          behaviour_id: phase === 'finalise' ? null : behaviour_id,
        })),
      ];
      writeAndPassQueries();
    };
    const queries = () => (session().tree as ThreatResearchTree).behaviours[0].opportunities
      .map(({ detection }) => detection.query);

    it.each<[string, string, ...[string, string][]]>([
      ['QA failed', 'failed', ['qa', 'failed']],
      ['QA failed and there is an old end', 'failed', ['qa', 'failed'], ['finalise', 'completed']],
      ['QA still waited', 'cancelled', ['qa', 'pending']],
    ])('ends it without touching its queries when only %s', async (_name, status, ...rest) => {
      connectOld(status, ...rest);
      expect((await resume()).body).toMatchObject({ ok: true, retried: 1 });
      expect(session()).toMatchObject({ status: 'running' });
      expect(jobs().map(row => row.phase)).not.toContain('qa');
      expect(await runQueue()).toEqual(['finalise']);
      expect(session()).toMatchObject({ status: 'completed', failure_reason: null });
      expect(queries()).toEqual(['Kept 1', 'Kept 2']);
    });

    it('ends it when a detection failed too', async () => {
      connectOld('failed', ['qa', 'failed'], ['detection', 'failed', 'b1/o2']);
      expect((await resume()).body).toMatchObject({ retried: 1 });
      expect(await runQueue()).toEqual(['detection', 'siem_test', 'finalise']);
      expect(session()).toMatchObject({ status: 'completed' });
      expect(queries()[0]).toBe('Kept 1');
    });

    it('changes nothing when the last step cannot be added', async () => {
      connectOld('failed', ['qa', 'failed']);
      const before = structuredClone([jobs(), session()]);
      db.failures['insert threat_research_jobs'] = 'x';
      expect((await resume()).status).toBe(500);
      expect([jobs(), session()]).toEqual(before);
    });
  });

  it.each([
    ['the end of the session', {}],
    ['the steps after the planner', { tree: { planner_status: 'degraded', behaviours: [] } }],
  ])('changes nothing when the old steps cannot be removed: %s', async (_name, overrides) => {
    connectWithoutQueries(overrides);
    Object.assign(jobs().find(row => row.phase === 'detection')!, { status: 'failed' });
    const before = structuredClone([jobs(), session()]);
    db.failures['delete threat_research_jobs'] = 'x';
    expect(await resume()).toEqual({ status: 500, body: { error: 'Failed to reset the old steps' } });
    expect([jobs(), session()]).toEqual(before);
  });

  it('does not start a session whose planner could not be reset', async () => {
    connectWithoutQueries({ tree: { planner_status: 'degraded', behaviours: [] } });
    Object.assign(jobs().find(row => row.phase === 'detection')!, { status: 'failed' });
    jobs().splice(jobs().findIndex(row => row.phase === 'opportunity_planning'), 1);
    expect((await resume()).status).toBe(200);
    expect(session()).toMatchObject({ status: 'failed' }); // its detections are gone, so no job would ever end it
  });
});
