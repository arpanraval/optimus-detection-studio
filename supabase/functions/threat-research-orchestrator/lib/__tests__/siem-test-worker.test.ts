// supabase/functions/threat-research-orchestrator/lib/__tests__/siem-test-worker.test.ts
//
// The SIEM test as a queued job: when it is queued, what it reads and writes, and that nothing about it can change how
// a research session ends.

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { BudgetExceededError } from '../../../_shared/aiTelemetry.ts';
import type { SiemQueryTest } from '../../../_shared/siem-query-test.ts';
import { AnthropicError } from '../llm/anthropic-raw.ts';
import { queueSiemTest, runJob } from '../orchestrator.ts';
import type { GeneratedDetection, SiemTestResult, ThreatResearchTree } from '../types.ts';
import { makeFakeSupabase, type FakeSupabase, type Row } from './helpers/fake-supabase.ts';

const mocks = vi.hoisted(() => ({
  testSiemQuery: vi.fn(), generate: vi.fn(), library: vi.fn(), callAnthropic: vi.fn(),
}));
vi.mock('../../../_shared/siem-query-test.ts', async importOriginal => ({
  ...await importOriginal<object>(), testSiemQuery: mocks.testSiemQuery,
}));
vi.mock('../../../_shared/defender-hunting.ts', async importOriginal => ({
  ...await importOriginal<object>(), decryptCredentials: async (data: string) => ({ clientSecret: `plain-${data}` }),
}));
vi.mock('../agents/detection-engineer.ts', async importOriginal => ({
  ...await importOriginal<object>(),
  generateDetectionForOpportunity: mocks.generate,
  checkLibraryCoverage: mocks.library,
}));
vi.mock('../llm/anthropic-direct.ts', async importOriginal => ({
  ...await importOriginal<object>(), callAnthropic: mocks.callAnthropic,
}));
vi.mock('../actor-coverage.ts', () => ({ buildActorCoverageSeed: async () => [] }));
vi.mock('../validators/index.ts', () => ({ runDetectionValidators: async () => ({}) }));

const LEAF = 'b1/o1';
const QUERY = 'SigninLogs | take 10';
const SAMPLE = { UserPrincipalName: 'sample-user@example.com' };

const passed: SiemQueryTest = {
  status: 'passed', reason: null, hitCount: 3, countIsMinimum: false, errorMessage: null, errorGuidance: null,
  warnings: [], missingName: null,
  run: {
    status: 'success', validationPassed: true, windowApplied: true,
    schemaWarnings: [{ code: 'x', message: 'careful' }], sample: [SAMPLE], breakdown: null, durationMs: 40,
  },
};

function leaf(overrides: Partial<GeneratedDetection> = {}): GeneratedDetection {
  return {
    id: 'd_o1', name: 'Sign-in', description: '', query_language: 'KQL', query: QUERY, mitre_technique_ids: [],
    unverified_mitre_ids: [], tactic: 'execution', suggested_severity: 'High', suggested_detection_type: 'Detection',
    feasibility: 'covered', feasibility_notes: '', citations: [], covers_behaviour_ids: ['b1'], qa: null,
    qa_error: null, saved_detection_id: null, archived: false, ...overrides,
  };
}

function setup({ status = 'running', detection = leaf(), session = {}, jobs = [], tables = {} }: {
  status?: string; detection?: GeneratedDetection; session?: Row; jobs?: Row[]; tables?: Record<string, Row[]>;
} = {}): FakeSupabase {
  const tree = {
    subject: { classification: 'technique', subject: 'x', brief: '', intel_summary: {}, citations: [] },
    preflight: null, tactic_summary: [], open_questions: [],
    behaviours: [{
      id: 'b1', title: 'B', tactic: 'execution', mitre_technique_ids: [],
      opportunities: [{ id: 'o1', title: 'Odd sign-in', description: '', detection }],
    }],
  } as unknown as ThreatResearchTree;
  return makeFakeSupabase({
    threat_research_sessions: [{
      id: 's1', user_id: 'user-1', input_text: 'x', status, tree, siem_integration_id: null,
      environment_snapshot: { siem_platforms: ['Microsoft Sentinel'] }, failure_reason: null, completed_at: 'before',
      ...session,
    }],
    threat_research_jobs: jobs,
    profiles: [{ id: 'user-1', role: 'admin', permission_overrides: null }],
    integrations: [
      integration('theirs', { user_id: 'user-2', is_default: true }), integration('mine'),
      integration('offline', { status: 'error', is_default: true }),
      integration('elastic', { provider: 'elastic', is_default: true }),
    ],
    integration_credentials: [{ integration_id: 'mine', encrypted_data: 'mine', created_at: '2026-01-01' }],
    ...tables,
  });
}
function integration(id: string, overrides: Row = {}): Row {
  return {
    id, user_id: 'user-1', name: `${id} workspace`, provider: 'sentinel', status: 'connected', is_default: false,
    updated_at: '2026-01-01T00:00:00Z', config: { workspaceName: id }, ...overrides,
  };
}
const job = (phase: string, overrides: Row = {}): Row => ({
  id: `job-${phase}`, session_id: 's1', phase, behaviour_id: LEAF, status: 'running', attempt_count: 0, ...overrides,
});

const storedSession = (db: FakeSupabase) => db.tables.threat_research_sessions[0];
const storedLeaf = (db: FakeSupabase) =>
  (storedSession(db).tree as ThreatResearchTree).behaviours[0].opportunities[0].detection;
const storedJob = (db: FakeSupabase, phase: string) => db.tables.threat_research_jobs.find(row => row.phase === phase);
const calls = (db: FakeSupabase, name: string) => db.rpcCalls.filter(call => call.name === name);
const events = (db: FakeSupabase, type: string) =>
  db.tables.threat_research_events.filter(event => event.event_type === type);

beforeEach(() => {
  mocks.testSiemQuery.mockReset().mockResolvedValue(passed);
  mocks.generate.mockReset().mockResolvedValue(leaf());
  mocks.library.mockReset().mockResolvedValue(null);
  mocks.callAnthropic.mockReset().mockRejectedValue(new Error('api-detail'));
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('siem_test job', () => {
  async function run(options: Parameters<typeof setup>[0] = {}, prepare: (db: FakeSupabase) => void = () => {}) {
    const db = setup({ jobs: [job('siem_test')], ...options });
    prepare(db);
    await runJob(db.client, 'job-siem_test');
    return db;
  }

  it('runs the query on the connection of the session owner and stores the result', async () => {
    const db = await run();
    expect(mocks.testSiemQuery).toHaveBeenCalledExactlyOnceWith({
      provider: 'sentinel', config: { workspaceName: 'mine' }, credentials: { clientSecret: 'plain-mine' },
      query: QUERY, language: 'KQL', windowDays: 30,
    });
    const [saved] = db.tables.detection_preflight_runs;
    expect(saved).toMatchObject({
      user_id: 'user-1', integration_id: 'mine', detection_id: 'research:s1/b1/o1', research_session_id: 's1',
      provider: 'sentinel', window_days: 30, status: 'success', validation_passed: true, hit_count: 3,
      window_applied: true, query_text: QUERY, query_language: 'KQL', sample: [SAMPLE], duration_ms: 40,
    });
    expect(storedLeaf(db).siem_test).toMatchObject({
      status: 'passed', siem: 'Microsoft Sentinel', integration_id: 'mine', integration_name: 'mine workspace',
      hit_count: 3, preflight_run_id: saved.id,
    });
    expect(storedJob(db, 'siem_test')).toMatchObject({ status: 'completed' });
  });

  it('keeps sample events and credentials out of the tree, the events and the logs', async () => {
    const db = await run();
    const visible = JSON.stringify([
      storedSession(db), db.tables.threat_research_events, vi.mocked(console.error).mock.calls,
      vi.mocked(console.warn).mock.calls, vi.mocked(console.log).mock.calls,
    ]);
    expect(visible).not.toMatch(/sample-user|plain-mine/);
  });

  it('announces the test with status, reason, hit count and connection name only', async () => {
    const db = await run();
    expect(events(db, 'siem_test_started')).toMatchObject([{ agent: 'orchestrator' }]);
    expect(events(db, 'siem_test_completed')).toMatchObject([{ agent: 'orchestrator' }]);
    expect(events(db, 'siem_test_completed')[0].payload)
      .toEqual({ status: 'passed', reason: null, hit_count: 3, integration_name: 'mine workspace' });
  });

  it('changes only its own keys, so a detection saved during the test stays saved', async () => {
    const db = await run({}, fake => {
      mocks.testSiemQuery.mockImplementation(async () => {
        storedLeaf(fake).saved_detection_id = 'lib-1';
        return passed;
      });
    });
    expect(storedLeaf(db).saved_detection_id).toBe('lib-1');
    expect(calls(db, 'tr_patch_detection').map(call => Object.keys(call.args.p_patch as object)))
      .toEqual([['siem_test']]);
  });

  it('drops the result when the query was rewritten during the test', async () => {
    const db = await run({}, fake => {
      mocks.testSiemQuery.mockImplementation(async () => {
        storedLeaf(fake).query = 'NewQuery';
        return passed;
      });
    });
    expect(storedLeaf(db)).toMatchObject({ query: 'NewQuery' });
    expect(calls(db, 'tr_patch_detection')).toEqual([]);
    expect(storedJob(db, 'siem_test')).toMatchObject({ status: 'completed' });
    expect(events(db, 'siem_test_completed')).toMatchObject([{
      message: expect.stringContaining('the query changed during the test'),
      payload: { status: 'not_tested', reason: null, hit_count: null, integration_name: 'mine workspace' },
    }]);
  });

  /** Makes the re-read of the tree after the test fail this many times. */
  function failRereads(fake: FakeSupabase, times: number) {
    mocks.testSiemQuery.mockImplementation(async () => {
      fake.failures['select threat_research_sessions'] = 'down';
      fake.before['select threat_research_sessions'] = () => {
        if (times-- <= 0) delete fake.failures['select threat_research_sessions'];
      };
      return passed;
    });
  }

  it('reads the detection once more when the first read fails', async () => {
    const db = await run({}, fake => failRereads(fake, 1));
    expect(storedLeaf(db).siem_test).toMatchObject({ status: 'passed' });
  });

  it('writes nothing over a query it could not check, and still completes', async () => {
    const db = await run({}, fake => failRereads(fake, 2));
    expect(calls(db, 'tr_patch_detection')).toEqual([]);
    expect(storedJob(db, 'siem_test')).toMatchObject({ status: 'completed' });
    expect(events(db, 'siem_test_completed')).toHaveLength(1);
  });

  describe('when the same test was started over', () => {
    const timedOut = { ...passed, status: 'not_tested', reason: 'timeout', hitCount: null };
    /** Runs `during` while the first worker waits for the SIEM, which then answers with `result`. */
    const runWith = (result: unknown, during: (db: FakeSupabase) => Promise<unknown>) => run({}, fake => {
      mocks.testSiemQuery.mockImplementationOnce(async () => {
        await queueSiemTest(fake.client, 's1', LEAF);
        await during(fake);
        return result;
      });
    });

    it('keeps the newer result when the older worker ends last', async () => {
      const db = await runWith(timedOut, fake => runJob(fake.client, 'job-siem_test'));
      expect(storedLeaf(db).siem_test).toMatchObject({ status: 'passed' });
      expect(calls(db, 'tr_patch_detection')).toHaveLength(1);
      expect(calls(db, 'tr_promote_finalise_if_ready')).toHaveLength(1);
      expect(events(db, 'siem_test_completed').map(event => event.message))
        .toEqual([expect.stringContaining('it runs'), expect.stringContaining('a newer test replaced this one')]);
    });

    it('leaves a test that is still waiting in the queue', async () => {
      const db = await runWith(timedOut, async () => {});
      expect(storedJob(db, 'siem_test')).toMatchObject({ status: 'pending', completed_at: null });
      expect(storedLeaf(db).siem_test).toBeUndefined();
      expect(calls(db, 'tr_promote_finalise_if_ready')).toEqual([]);

      await runJob(db.client, 'job-siem_test');
      expect(storedLeaf(db).siem_test).toMatchObject({ status: 'passed' });
      expect(storedJob(db, 'siem_test')).toMatchObject({ status: 'completed' });
    });

    it('does not let the session finish while the newer test runs', async () => {
      const db = await runWith(passed, async fake => {
        await (fake.client as { rpc: (name: string, args: Row) => Promise<unknown> })
          .rpc('tr_claim_job', { p_job_id: 'job-siem_test' });
      });
      expect(storedJob(db, 'siem_test')).toMatchObject({ status: 'running' });
      expect(storedLeaf(db).siem_test).toBeUndefined();
      expect(calls(db, 'tr_promote_finalise_if_ready')).toEqual([]);
    });
  });

  it('tests nothing when it cannot tell which run it holds, and leaves the job to be started again', async () => {
    const db = await run({}, fake => { fake.failures['select threat_research_jobs'] = 'down'; });
    expect(mocks.testSiemQuery).not.toHaveBeenCalled();
    expect(storedJob(db, 'siem_test')).toMatchObject({ status: 'running' });
  });

  it.each<[string, Parameters<typeof setup>[0], Partial<SiemTestResult>]>([
    ['a SIEM that cannot be tested', { session: { environment_snapshot: { siem_platforms: ['Splunk'] } } },
      { reason: 'unsupported_siem', siem: 'Splunk' }],
    ['no SIEM', { session: { environment_snapshot: null } }, { reason: 'unsupported_siem', siem: null }],
    ['an owner who may not run queries', { tables: { profiles: [{ id: 'user-1', role: 'analyst' }] } },
      { reason: 'no_permission' }],
    ['an owner without a profile', { tables: { profiles: [] } }, { reason: 'no_permission' }],
    ['only connections of other users or that are offline', {
      tables: { integrations: [integration('theirs', { user_id: 'user-2' }), integration('off', { status: 'error' })] },
    }, { reason: 'no_connection', integration_id: null, integration_name: null }],
    ['a chosen connection of another user, and none of their own', {
      session: { siem_integration_id: 'theirs' },
      tables: { integrations: [integration('theirs', { user_id: 'user-2' })] },
    }, { reason: 'no_connection' }],
    ['a connection without credentials', { tables: { integration_credentials: [] } },
      { reason: 'no_connection', integration_id: 'mine', integration_name: 'mine workspace' }],
  ])('is not tested with %s', async (_name, options, expected) => {
    const db = await run(options);
    expect(storedLeaf(db).siem_test).toMatchObject({ status: 'not_tested', preflight_run_id: null, ...expected });
    expect(storedLeaf(db).siem_test!.guidance).toBeTruthy();
    expect(mocks.testSiemQuery).not.toHaveBeenCalled();
    expect(db.tables.detection_preflight_runs ?? []).toEqual([]);
    expect(storedJob(db, 'siem_test')).toMatchObject({ status: 'completed' });
  });

  it('uses the connection the user chose', async () => {
    const db = await run({
      session: { siem_integration_id: 'second' },
      tables: {
        integrations: [integration('mine', { is_default: true }), integration('second')],
        integration_credentials: [{ integration_id: 'second', encrypted_data: 'second' }],
      },
    });
    expect(storedLeaf(db).siem_test).toMatchObject({ status: 'passed', integration_id: 'second' });
  });

  it('never replaces the chosen connection by another one', async () => {
    const db = await run({
      session: { siem_integration_id: 'chosen' },
      tables: { integrations: [
        integration('mine', { is_default: true }), integration('chosen', { status: 'error', name: 'Defender Lab' }),
      ] },
    });
    expect(mocks.testSiemQuery).not.toHaveBeenCalled();
    expect(storedLeaf(db).siem_test).toMatchObject({
      status: 'not_tested', reason: 'no_connection', preflight_run_id: null,
      guidance: 'Defender Lab is not connected. Reconnect it, then test the query again.',
      integration_id: 'chosen', integration_name: 'Defender Lab',
    });
    expect(db.tables.detection_preflight_runs ?? []).toEqual([]);
  });

  const removed = (id: string) => integration(id, { status: 'disabled', archived_at: '2026-12-20T00:00:00+00:00' });

  it.each([
    ['was deleted', []],
    ['was removed', [removed('chosen')]],
    ['belongs to another user', [integration('chosen', { user_id: 'user-2', name: 'Their secret name' })]],
    ['belongs to another SIEM', [integration('chosen', { provider: 'elastic' })]],
  ])('tests as without a choice when the chosen connection %s', async (_name, chosen) => {
    const session = { siem_integration_id: 'chosen' };
    const db = await run({ session, tables: { integrations: [...chosen, integration('mine')] } });
    expect(storedLeaf(db).siem_test).toMatchObject({ status: 'passed', integration_id: 'mine' });
    expect(JSON.stringify(storedLeaf(db))).not.toContain('Their secret name');

    const without = await run({ session, tables: { integrations: chosen } });
    expect(storedLeaf(without).siem_test).toMatchObject({
      status: 'not_tested', reason: 'no_connection', integration_id: null, integration_name: null,
    });
  });

  it('never tests in a removed connection, whatever else its row says', async () => {
    const db = await run({ tables: {
      integrations: [{ ...removed('old'), status: 'connected', is_default: true }, integration('mine')],
    } });
    expect(storedLeaf(db).siem_test).toMatchObject({ status: 'passed', integration_id: 'mine' });
  });

  it.each(['select profiles', 'select integrations', 'select integration_credentials'])(
    'is unreachable, not a missing connection, when the database fails (%s)', async operation => {
      const db = await run({}, fake => { fake.failures[operation] = 'down'; });
      expect(storedLeaf(db).siem_test).toMatchObject({ status: 'not_tested', reason: 'unreachable' });
      expect(storedJob(db, 'siem_test')).toMatchObject({ status: 'completed' });
    });

  it('asks the Defender table list by exact name', async () => {
    mocks.testSiemQuery.mockResolvedValue({
      ...passed, status: 'missing_data', hitCount: null, missingName: 'EmailEvents',
    });
    const options = {
      session: { environment_snapshot: { siem_platforms: ['Microsoft Defender XDR'] } },
      tables: { integrations: [integration('mine', { provider: 'defender_xdr' })] },
    };
    const known = await run({
      ...options, tables: { ...options.tables, defender_xdr_tables: [{ name: 'EmailEvents' }] },
    });
    expect(storedLeaf(known).siem_test!.status).toBe('missing_data');
    const unknown = await run(options);
    expect(storedLeaf(unknown).siem_test!.status).toBe('query_error');
    const broken = await run(options, fake => { fake.failures['select defender_xdr_tables'] = 'down'; });
    expect(storedLeaf(broken).siem_test!.status).toBe('missing_data');
  });

  describe('when the SIEM did not answer two other tests', () => {
    const MINUTE = 60_000;
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    /** Other detections of the session, one per result. */
    const addResults = (...results: Partial<SiemTestResult>[]) => (fake: FakeSupabase) => {
      (storedSession(fake).tree as ThreatResearchTree).behaviours[0].opportunities.push(
        ...results.map((result, i) => ({
          id: `other${i}`, title: 'Other', description: '',
          detection: leaf({ siem_test: {
            status: 'not_tested', reason: 'unreachable', integration_id: 'mine', ...result,
          } as SiemTestResult }),
        }) as never),
      );
    };
    const failedAt = (tested_at: string) => addResults({ tested_at }, { tested_at });

    it('skips the test in a running session, without a run', async () => {
      const db = await run({}, failedAt(ago(9 * MINUTE)));
      expect(mocks.testSiemQuery).not.toHaveBeenCalled();
      expect(storedLeaf(db).siem_test).toMatchObject({
        status: 'not_tested', reason: 'unreachable', guidance: expect.stringMatching(/^mine workspace did not answer/),
        skipped: true, integration_id: 'mine', integration_name: 'mine workspace',
      });
      expect(db.tables.detection_preflight_runs ?? []).toEqual([]);
      expect(storedJob(db, 'siem_test')).toMatchObject({ status: 'completed' });
      expect(calls(db, 'tr_promote_finalise_if_ready')).toHaveLength(1);
    });

    it('runs the test in a running session when that was more than 10 minutes ago', async () => {
      const db = await run({}, failedAt(ago(11 * MINUTE)));
      expect(storedLeaf(db).siem_test).toMatchObject({ status: 'passed' });
    });

    describe.each(['completed', 'partial', 'failed'])('in a %s session', status => {
      const asked = ago(20 * MINUTE).replace('Z', '+00:00'); // as PostgREST writes it
      const askedMs = Date.parse(asked);
      const at = (ms: number) => new Date(askedMs + ms).toISOString();
      const runBatch = (prepare: (db: FakeSupabase) => void) =>
        run({ status, jobs: [job('siem_test', { created_at: asked })] }, prepare);

      // The first one failed in the same millisecond as the request. The age of a failure does not matter here.
      it.each([0, 5 * MINUTE])('skips the test when they failed %i ms after the user asked for it', async ms => {
        const db = await runBatch(failedAt(at(ms)));
        expect(mocks.testSiemQuery).not.toHaveBeenCalled();
        expect(storedLeaf(db).siem_test).toMatchObject({ status: 'not_tested', skipped: true });
        expect(storedJob(db, 'siem_test')).toMatchObject({ status: 'completed' });
        expect(calls(db, 'tr_promote_finalise_if_ready')).toEqual([]);
      });

      it('runs the test when they failed before, because the connection may be repaired', async () => {
        const db = await runBatch(failedAt(at(-1)));
        expect(storedLeaf(db).siem_test).toMatchObject({ status: 'passed' });
      });

      it('runs the test when only one failed since the user asked for it', async () => {
        const db = await runBatch(addResults({ tested_at: at(-1) }, { tested_at: at(1) }));
        expect(storedLeaf(db).siem_test).toMatchObject({ status: 'passed' });
      });

      it('runs the test when another one was answered since then, but not for an older answer', async () => {
        const failures = [{ tested_at: at(1) }, { tested_at: at(2) }];
        const answered = { status: 'passed', reason: null } as const;
        const now = await runBatch(addResults(...failures, { ...answered, tested_at: at(3) }));
        expect(storedLeaf(now).siem_test).toMatchObject({ status: 'passed' });
        const before = await runBatch(addResults(...failures, { ...answered, tested_at: at(-1) }));
        expect(storedLeaf(before).siem_test).toMatchObject({ skipped: true });
      });
    });

    it('does not count a skipped test', async () => {
      const tested_at = ago(MINUTE);
      const db = await run({}, addResults({ tested_at }, { tested_at, skipped: true }));
      expect(storedLeaf(db).siem_test).toMatchObject({ status: 'passed' });
      expect(storedLeaf(db).siem_test).not.toHaveProperty('skipped');
    });
  });

  describe('when the SIEM rejects the query', () => {
    const rejected: SiemQueryTest = {
      ...passed, status: 'query_error', hitCount: null, errorMessage: "Failed to resolve 'SigninLog'",
      run: { ...passed.run, status: 'error', validationPassed: false, sample: [] },
    };
    const FIXED = 'SigninLogs | take 5';
    const answer = {
      text: `\`\`\`kql\n${FIXED}\n\`\`\``, toolUses: [], rawAssistantContent: [],
      usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, cacheCreationInputTokens: 0 },
    };

    it('has the AI correct it once, tests the correction and keeps both versions', async () => {
      mocks.testSiemQuery.mockResolvedValueOnce(rejected);
      mocks.callAnthropic.mockResolvedValue(answer);
      const db = await run();
      expect(mocks.callAnthropic).toHaveBeenCalledTimes(1);
      const [, request] = mocks.callAnthropic.mock.calls[0];
      expect(request.systemInstruction).toContain('in KQL that Microsoft Sentinel refused to run');
      expect(request.messages[0].content).toContain('What this query should detect: Odd sign-in. ');
      expect(mocks.testSiemQuery.mock.calls.map(([call]) => call.query)).toEqual([QUERY, FIXED]);
      expect(storedLeaf(db)).toMatchObject({
        query: FIXED, active_version: 2,
        siem_test: { status: 'passed', fix: { outcome: 'fixed', first_error: rejected.errorMessage } },
        candidate_versions: [
          { version: 1, query: QUERY, source: 'generated', validation: { problems: [rejected.errorMessage] } },
          { version: 2, query: FIXED, source: 'siem_fix', validation: { checked: true, problems: [] } },
        ],
      });
      expect(storedJob(db, 'siem_test')).toMatchObject({ status: 'completed' });
      expect(JSON.stringify(db.tables.threat_research_events)).not.toMatch(/SigninLog/);
    });

    describe('for a detection that is in the library', () => {
      const fixIt = () => {
        mocks.testSiemQuery.mockResolvedValue(passed).mockResolvedValueOnce(rejected);
        mocks.callAnthropic.mockResolvedValue(answer);
      };

      it('says that the library still has the rejected query', async () => {
        fixIt();
        const db = await run({ detection: leaf({ saved_detection_id: 'lib-1' }) });
        expect(storedLeaf(db)).toMatchObject({ query: FIXED, saved_detection_id: 'lib-1', library_outdated: true });
      });

      it('notices a save that happened during the test', async () => {
        const db = await run({}, fake => {
          fixIt();
          mocks.callAnthropic.mockImplementation(async () => {
            storedLeaf(fake).saved_detection_id = 'lib-1';
            return answer;
          });
        });
        expect(storedLeaf(db)).toMatchObject({ query: FIXED, saved_detection_id: 'lib-1', library_outdated: true });
      });

      it('says nothing without a fix, or when it was never saved', async () => {
        mocks.testSiemQuery.mockResolvedValue(rejected);
        const unfixed = await run({ detection: leaf({ saved_detection_id: 'lib-1' }) });
        expect(storedLeaf(unfixed)).not.toHaveProperty('library_outdated');
        fixIt();
        const unsaved = await run();
        expect(storedLeaf(unsaved).query).toBe(FIXED);
        expect(storedLeaf(unsaved)).not.toHaveProperty('library_outdated');
      });
    });

    it('says so when the AI budget of the workspace blocks the call', async () => {
      mocks.testSiemQuery.mockResolvedValue(rejected);
      mocks.callAnthropic.mockRejectedValue(new BudgetExceededError({
        scope: 'org', scopeValue: null, limitUsd: 100, currentUsd: 101,
      }));
      const db = await run();
      expect(storedLeaf(db).siem_test!.fix).toMatchObject({
        outcome: 'unavailable',
        note: 'There was no automatic fix: the AI budget for this workspace is used up.',
      });
    });

    it.each(['running', 'completed'])('keeps the first result in a %s session when the AI call fails', async status => {
      mocks.testSiemQuery.mockResolvedValue(rejected);
      mocks.callAnthropic.mockRejectedValue(new AnthropicError({
        kind: 'account', status: 401, retryable: false, scope: 'account', type: null, message: 'api-detail',
        retryAfterS: null,
      }));
      const db = await run({ status });
      expect(mocks.testSiemQuery).toHaveBeenCalledTimes(1);
      expect(storedLeaf(db)).toMatchObject({
        query: QUERY, siem_test: { status: 'query_error', error_message: rejected.errorMessage,
          fix: { outcome: 'unavailable', note: expect.stringContaining('the AI service was not available') } },
      });
      expect(JSON.stringify(storedLeaf(db))).not.toContain('api-detail');
      expect(calls(db, 'tr_abort_session')).toEqual([]);
      expect(storedSession(db)).toMatchObject({ status, failure_reason: null });
      expect(storedJob(db, 'siem_test')).toMatchObject({ status: 'completed' });
    });
  });

  it('keeps the result when the run cannot be saved', async () => {
    const db = await run({}, fake => { fake.failures['insert detection_preflight_runs'] = 'bad json'; });
    expect(storedLeaf(db).siem_test).toMatchObject({ status: 'passed', preflight_run_id: null });
  });

  it('writes a plain result when the real one cannot be stored, and still completes', async () => {
    const db = await run({}, fake => {
      fake.failures['rpc tr_patch_detection'] = 'unsupported character';
      fake.before['rpc tr_patch_detection'] = () => {
        if (calls(fake, 'tr_patch_detection').length > 1) delete fake.failures['rpc tr_patch_detection'];
      };
    });
    expect(storedLeaf(db).siem_test).toMatchObject({ status: 'not_tested', reason: 'unreachable' });
    expect(storedJob(db, 'siem_test')).toMatchObject({ status: 'completed' });
  });

  it('completes even when nothing can be stored', async () => {
    const db = await run({}, fake => { fake.failures['rpc tr_patch_detection'] = 'down'; });
    expect(storedJob(db, 'siem_test')).toMatchObject({ status: 'completed' });
    expect(events(db, 'job_failed')).toEqual([]);
  });

  it.each([
    ['is gone', { behaviour_id: 'b9/o9' }, leaf()],
    ['holds no query', {}, leaf({ query: '' })],
    ['was discarded', {}, leaf({ archived: true })],
  ])('completes without a test when the detection %s', async (_name, overrides, detection) => {
    const db = await run({ jobs: [job('siem_test', overrides)], detection });
    expect(mocks.testSiemQuery).not.toHaveBeenCalled();
    expect(calls(db, 'tr_patch_detection')).toEqual([]);
    expect(storedJob(db, 'siem_test')).toMatchObject({ status: 'completed' });
  });

  it('starts the next test, then checks whether the session can finish', async () => {
    const db = await run();
    expect(calls(db, 'threat_research_dispatch_next_in_phase').map(call => call.args.p_phase)).toEqual(['siem_test']);
    const steps = db.log.filter(step => /update threat_research_jobs|dispatch_next|promote_finalise/.test(step));
    expect(steps).toEqual([
      'update threat_research_jobs', 'rpc threat_research_dispatch_next_in_phase', 'rpc tr_promote_finalise_if_ready',
    ]);
  });

  it.each(['completed', 'partial', 'failed'])('tests again in a %s session, same outcome', async status => {
    const db = await run({ status, session: { failure_reason: 'as it was' } });
    expect(storedLeaf(db).siem_test).toMatchObject({ status: 'passed' });
    expect(storedSession(db)).toMatchObject({ status, failure_reason: 'as it was', completed_at: 'before' });
    expect(calls(db, 'tr_promote_finalise_if_ready')).toEqual([]);
    expect(db.log).not.toContain('update threat_research_sessions');
  });

  it('does not check for the end of a session cancelled during the test', async () => {
    const db = await run({}, fake => {
      mocks.testSiemQuery.mockImplementation(async () => {
        storedSession(fake).status = 'cancelled';
        return passed;
      });
    });
    expect(calls(db, 'tr_promote_finalise_if_ready')).toEqual([]);
    expect(storedSession(db).status).toBe('cancelled');
    expect(storedJob(db, 'siem_test')).toMatchObject({ status: 'completed' });
  });

  it('runs nothing when the session was cancelled before the test', async () => {
    const db = await run({ status: 'cancelled' });
    expect(mocks.testSiemQuery).not.toHaveBeenCalled();
    expect(storedJob(db, 'siem_test')).toMatchObject({ status: 'completed' });
    expect(storedLeaf(db).siem_test).toBeUndefined();
  });

  it('leaves a newer test alone when the session was cancelled and resumed meanwhile', async () => {
    const newer = { status: 'running', started_at: 'newer' };
    const db = await run({ status: 'cancelled' }, fake => {
      fake.before['update threat_research_jobs'] = () => {
        storedSession(fake).status = 'running';
        Object.assign(storedJob(fake, 'siem_test')!, newer);
      };
    });
    expect(storedJob(db, 'siem_test')).toMatchObject(newer);
    expect(calls(db, 'threat_research_dispatch_next_in_phase')).toEqual([]);
  });

  it('never marks the job failed, even when the session cannot be read', async () => {
    const db = await run({}, fake => { fake.failures['select threat_research_sessions'] = 'down'; });
    expect(storedJob(db, 'siem_test')).toMatchObject({ status: 'completed' });
  });
});

describe('a job that finds its session cancelled', () => {
  async function run(phase: string, resumed: boolean) {
    const db = setup({ status: 'cancelled', jobs: [job(phase, { attempt_count: 2 })] });
    if (resumed) {
      // The resume comes after the worker read the session and before it closes the job.
      db.before['update threat_research_jobs'] = () => { storedSession(db).status = 'running'; };
    }
    await runJob(db.client, `job-${phase}`);
    return db;
  }
  const PHASES = ['research', 'attack_research', 'detection', 'siem_test', 'finalise'];

  it.each(PHASES)('waits again when the session was resumed meanwhile: %s', async phase => {
    const db = await run(phase, true);
    expect(storedJob(db, phase)).toMatchObject({
      status: 'pending', attempt_count: 0, started_at: null, completed_at: null, failure_reason: null,
    });
    expect(calls(db, 'threat_research_dispatch_next_in_phase').map(call => call.args))
      .toEqual([{ p_session_id: 's1', p_phase: phase }]);
    // The gate does not look at the earlier phases, so it would end the session here.
    expect(calls(db, 'tr_promote_finalise_if_ready')).toEqual([]);
  });

  it('then does its work', async () => {
    const db = await run('detection', true);
    db.before = {};
    await runJob(db.client, 'job-detection');
    expect(storedJob(db, 'detection')).toMatchObject({ status: 'completed', failure_reason: null });
    expect(storedJob(db, 'siem_test')).toMatchObject({ status: 'pending' });
  });

  it.each(PHASES)('is over when the session stays cancelled: %s', async phase => {
    const db = await run(phase, false);
    expect(storedJob(db, phase)).toMatchObject({ status: 'completed', failure_reason: 'session cancelled' });
    expect(calls(db, 'threat_research_dispatch_next_in_phase')).toEqual([]);
  });
});

describe('detection job', () => {
  const old = {
    siem_test: { status: 'passed' } as SiemTestResult, active_version: 2, library_outdated: true,
    candidate_versions: [{ version: 1, query: 'old', source: 'generated' as const, created_at: '' }],
  };
  const CLEARED = { siem_test: null, candidate_versions: [], active_version: null, library_outdated: false };

  async function run(prepare: (db: FakeSupabase) => void = () => {}, options: Parameters<typeof setup>[0] = {}) {
    const db = setup({ jobs: [job('detection')], detection: leaf({ query: 'old', ...old }), ...options });
    prepare(db);
    await runJob(db.client, 'job-detection');
    return db;
  }

  it('queues the test before the detection is completed, so the session cannot finish in between', async () => {
    const db = await run();
    const steps = db.log.filter(step => /threat_research_jobs|dispatch_next|promote_finalise/.test(step));
    expect(steps).toEqual([
      'upsert threat_research_jobs', 'update threat_research_jobs', 'rpc threat_research_dispatch_next_in_phase',
      'rpc threat_research_dispatch_next_in_phase', 'rpc tr_promote_finalise_if_ready',
    ]);
    expect(calls(db, 'threat_research_dispatch_next_in_phase').map(call => call.args.p_phase))
      .toEqual(['siem_test', 'detection']);
    expect(storedJob(db, 'siem_test')).toMatchObject({ behaviour_id: LEAF, status: 'pending', attempt_count: 0 });
    expect(storedLeaf(db)).toMatchObject({ query: QUERY, ...CLEARED });
  });

  it('starts the existing test job over when a detection is written again', async () => {
    const finished = job('siem_test', {
      status: 'failed', attempt_count: 3, started_at: 'x', completed_at: 'x', failure_reason: 'x',
      created_at: '2026-01-01T00:00:00+00:00',
    });
    const before = Date.now();
    const db = await run(undefined, { jobs: [job('detection'), finished] });
    expect(db.tables.threat_research_jobs.filter(row => row.phase === 'siem_test')).toEqual([{
      ...finished, status: 'pending', attempt_count: 0, started_at: null, completed_at: null, failure_reason: null,
      created_at: expect.any(String),
    }]);
    // A detection can be written again in a finished session, where only failures since this time count.
    expect(Date.parse(String(storedJob(db, 'siem_test')!.created_at))).toBeGreaterThanOrEqual(before);
  });

  it('still completes the detection when the test cannot be queued', async () => {
    const db = await run(fake => { fake.failures['upsert threat_research_jobs'] = 'down'; });
    expect(storedJob(db, 'detection')).toMatchObject({ status: 'completed' });
    expect(calls(db, 'tr_promote_finalise_if_ready')).toHaveLength(1);
    expect(storedLeaf(db)).toMatchObject({ query: QUERY, siem_test: null });
  });

  it('tests the new query of a detection that used to be a library rule', async () => {
    const reused = leaf({ query: 'old', reused_from_library: true, saved_detection_id: 'lib-9' });
    const db = await run(undefined, { detection: reused });
    expect(storedLeaf(db)).toMatchObject({ query: QUERY, reused_from_library: false, saved_detection_id: null });
    await runJob(db.client, String(storedJob(db, 'siem_test')!.id));
    expect(storedLeaf(db).siem_test).toMatchObject({ status: 'passed' });
  });

  it('keeps the library id of a detection the user saved', async () => {
    const db = await run(undefined, { detection: leaf({ query: 'old', saved_detection_id: 'lib-1' }) });
    expect(storedLeaf(db)).toMatchObject({ query: QUERY, saved_detection_id: 'lib-1' });
  });

  it('queues no test when no query could be written, and clears the old result', async () => {
    mocks.generate.mockResolvedValue(null);
    const db = await run(undefined, { detection: leaf({ query: ' ', ...old }) });
    expect(storedJob(db, 'siem_test')).toBeUndefined();
    expect(storedLeaf(db)).toMatchObject({ qa_error: 'engineer_failed', query: '', ...CLEARED });
  });

  it('keeps and tests the query it has when no new one could be written', async () => {
    mocks.generate.mockResolvedValue(null);
    const db = await run();
    expect(storedLeaf(db)).toEqual(leaf({ query: 'old', ...old }));
    expect(storedJob(db, 'siem_test')).toMatchObject({ status: 'pending' });
    expect(storedJob(db, 'detection')).toMatchObject({ status: 'completed' });
  });

  it.each<[string, Partial<GeneratedDetection>]>([
    ['a library rule', { reused_from_library: true, saved_detection_id: 'lib-9' }],
    ['a detection that failed before', { qa_error: 'engineer_failed' }],
  ])('does not keep the query of %s when no new one could be written', async (_name, overrides) => {
    mocks.generate.mockResolvedValue(null);
    const db = await run(undefined, { detection: leaf({ query: 'old', ...overrides }) });
    expect(storedJob(db, 'siem_test')).toBeUndefined();
    expect(storedLeaf(db)).toMatchObject({ ...overrides, qa_error: 'engineer_failed', query: '', ...CLEARED });
  });

  it('queues no test for a rule reused from the library, and clears the old result', async () => {
    mocks.library.mockResolvedValue({
      existing_detection_id: 'lib-9', name: 'Existing', query_language: 'KQL', status: 'Production',
      detection_query: 'SigninLogs | where ResultType != 0', mitre_technique_ids: ['T1110'], combined_score: 0.95,
      semantic_score: 0.9, keyword_score: 0.9,
    });
    const db = await run(fake => {
      const [opportunity] = (storedSession(fake).tree as ThreatResearchTree).behaviours[0].opportunities;
      Object.assign(opportunity, {
        mitre_technique_ids: ['T1110'], observable_chain: ['SigninLogs ResultType'], telemetry: ['SigninLogs'],
      });
    });
    expect(storedLeaf(db)).toMatchObject({ reused_from_library: true, saved_detection_id: 'lib-9', ...CLEARED });
    expect(storedJob(db, 'siem_test')).toBeUndefined();
  });
});
