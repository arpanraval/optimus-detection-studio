// supabase/functions/threat-research-orchestrator/lib/__tests__/siem-test-entry.test.ts
//
// The HTTP side of SIEM tests: testing one detection again, choosing a connection for a new session, and clearing old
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

describe('test_leaf', () => {
  const testLeaf = (body: Row = {}) => post('test_leaf', { session_id: 's1', behaviour_id: LEAF, ...body });
  const expectNothingQueued = () => {
    expect(db.tables.threat_research_jobs).toEqual([]);
    expect(db.log).not.toContain('rpc threat_research_dispatch_next_in_phase');
  };

  it.each(['completed', 'partial', 'failed'])('queues a test in a %s session and leaves it alone', async status => {
    connect({ status, failure_reason: 'as it was' });
    const before = structuredClone(db.tables.threat_research_sessions);
    const response = await testLeaf();
    const [job] = db.tables.threat_research_jobs;
    expect(response).toEqual({ status: 200, body: { ok: true, job_id: job.id } });
    expect(job).toMatchObject({ session_id: 's1', phase: 'siem_test', behaviour_id: LEAF, status: 'pending' });
    expect(db.rpcCalls).toContainEqual({
      name: 'threat_research_dispatch_next_in_phase', args: { p_session_id: 's1', p_phase: 'siem_test' },
    });
    expect(db.tables.threat_research_sessions).toEqual(before);
  });

  it('starts an earlier test over instead of adding a second job', async () => {
    connect({}, {
      threat_research_jobs: [{
        id: 'old', session_id: 's1', phase: 'siem_test', behaviour_id: LEAF, status: 'completed', attempt_count: 2,
      }],
    });
    expect((await testLeaf()).body).toEqual({ ok: true, job_id: 'old' });
    expect(db.tables.threat_research_jobs).toMatchObject([{ id: 'old', status: 'pending', attempt_count: 0 }]);
  });

  it.each(['pending', 'running'])('refuses a test that is already %s, at no cost', async status => {
    const existing = {
      id: 'old', session_id: 's1', phase: 'siem_test', behaviour_id: LEAF, status, attempt_count: 1, started_at: 'then',
    };
    connect({}, { threat_research_jobs: [{ ...existing }] });
    expect(await testLeaf()).toEqual({ status: 409, body: { error: 'This query is already being tested.' } });
    expect(db.tables.threat_research_jobs).toEqual([existing]);
    expect(db.log).not.toContain('rpc upsert_rate_limit');
    expect(db.log).not.toContain('rpc threat_research_dispatch_next_in_phase');
  });

  it.each([
    ['for the first time', []],
    ['again', [{
      id: 'old', session_id: 's1', phase: 'siem_test', behaviour_id: LEAF, status: 'completed', attempt_count: 1,
    }]],
  ])('lets one of two simultaneous requests through when a query is tested %s', async (_name, jobs) => {
    connect({}, { threat_research_jobs: jobs });
    const statuses = (await Promise.all([testLeaf(), testLeaf()])).map(response => response.status);
    expect(statuses.sort()).toEqual([200, 409]);
    expect(db.rpcCalls.filter(call => call.name === 'upsert_rate_limit')).toHaveLength(2); // both saw it free
    expect(db.rpcCalls.filter(call => call.name === 'threat_research_dispatch_next_in_phase')).toHaveLength(1);
    expect(db.tables.threat_research_jobs).toMatchObject([{ status: 'pending', attempt_count: 0 }]);
  });

  it.each(['pending', 'running', 'cancelled'])('refuses a %s session', async status => {
    connect({ status });
    expect((await testLeaf()).status).toBe(409);
    expectNothingQueued();
  });

  it.each([
    ['no session', { session_id: '' }, 400], ['a bare behaviour id', { behaviour_id: 'b1' }, 400],
    ['an unknown session', { session_id: 'nope' }, 404], ['an unknown detection', { behaviour_id: 'b1/o9' }, 400],
  ])('refuses %s', async (_name, body, status) => {
    expect((await testLeaf(body)).status).toBe(status);
    expectNothingQueued();
  });

  it("refuses another user's session", async () => {
    connect({ user_id: 'user-2' });
    expect((await testLeaf()).status).toBe(404);
    expectNothingQueued();
  });

  it.each([
    ['without a query of its own', { reused_from_library: true }], ['that was discarded', { archived: true }],
  ])('refuses a detection %s', async (_name, overrides) => {
    const detection = { id: 'd_o1', query: 'x', ...overrides };
    connect({ tree: { behaviours: [{ id: 'b1', opportunities: [{ id: 'o1', detection }] }] } });
    expect((await testLeaf()).status).toBe(400);
    expectNothingQueued();
  });

  it('refuses a user who may not run queries, before using up the rate limit', async () => {
    connect({}, { profiles: [{ id: 'user-1', role: 'analyst' }] });
    expect((await testLeaf()).status).toBe(403);
    expect(db.log).not.toContain('rpc upsert_rate_limit');
    expectNothingQueued();
  });

  it('shares the limit of the manual test: 10 in 5 minutes', async () => {
    await testLeaf();
    expect(db.rpcCalls.find(call => call.name === 'upsert_rate_limit')!.args)
      .toMatchObject({ p_key: 'user:user-1:preflight', p_max_requests: 10 });

    connect();
    const { rpc } = db.client as unknown as { rpc: (name: string, args: Row) => Promise<unknown> };
    Object.assign(db.client, {
      rpc: async (name: string, args: Row) =>
        name === 'upsert_rate_limit' ? { data: 11, error: null } : rpc(name, args),
    });
    expect((await testLeaf()).status).toBe(429);
    expectNothingQueued();
  });

  it('reports a job that could not be queued', async () => {
    db.failures['upsert threat_research_jobs'] = 'down';
    expect((await testLeaf()).status).toBe(500);
    connect();
    db.failures['select threat_research_jobs'] = 'down';
    expect((await testLeaf()).status).toBe(500);
    expectNothingQueued();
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
