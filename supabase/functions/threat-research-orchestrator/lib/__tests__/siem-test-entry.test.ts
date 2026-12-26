// supabase/functions/threat-research-orchestrator/lib/__tests__/siem-test-entry.test.ts
//
// The HTTP side of SIEM tests: testing one detection again, choosing a connection for a new session, and clearing old
// tests when a session is planned again.

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { getRegisteredHandler } from '../../../../../vitest.shims/deno-std-http-server.ts';
import { makeFakeSupabase, type FakeSupabase, type Row } from './helpers/fake-supabase.ts';

const mocks = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => mocks.client }));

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
  for (const method of ['warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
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

  it('refuses a detection without a query of its own', async () => {
    const detection = { id: 'd_o1', query: 'x', reused_from_library: true };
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

describe('resume_session', () => {
  it('removes old tests when the session is planned again', async () => {
    connect({ status: 'failed', tree: { planner_status: 'degraded', behaviours: [] } }, {
      threat_research_jobs: ['research', 'opportunity_planning', 'detection', 'siem_test', 'finalise'].map(phase =>
        ({ id: phase, session_id: 's1', phase, behaviour_id: null, status: 'completed' })),
    });
    expect((await post('resume_session', { session_id: 's1' })).status).toBe(200);
    expect(db.tables.threat_research_jobs.map(row => row.phase)).toEqual(['research', 'opportunity_planning']);
  });
});
