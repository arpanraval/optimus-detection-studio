// supabase/functions/threat-research-orchestrator/lib/__tests__/helpers/fake-supabase.ts
//
// An in-memory database with the small part of the Supabase client that the worker and the HTTP entry point use.
// Filters really filter, so a query that forgets one returns another user's row and the test fails.

import type { ThreatResearchTree } from '../../types.ts';

export type Row = Record<string, unknown>;

interface Result { data: unknown; error: { message: string } | null }

export interface FakeSupabase {
  /** Give this to the code under test as its Supabase client. */
  client: never;
  tables: Record<string, Row[]>;
  /** Every write and every RPC, in order, e.g. 'upsert threat_research_jobs' or 'rpc tr_claim_job'. */
  log: string[];
  rpcCalls: { name: string; args: Row }[];
  /** Makes an operation from `log` fail with this message. */
  failures: Record<string, string>;
  /** Runs just before an operation from `log`. */
  before: Record<string, () => void>;
}

/** Unique keys besides `id`. As in Postgres, a null in the key never conflicts. */
const UNIQUE_KEYS: Record<string, string> = { threat_research_jobs: 'session_id,phase,behaviour_id' };

const conflicts = (a: Row, b: Row, key: string) =>
  key.split(',').every(column => a[column] != null && a[column] === b[column]);

export function makeFakeSupabase(tables: Record<string, Row[]>, userId = 'user-1'): FakeSupabase {
  const db: FakeSupabase = {
    client: undefined as never, tables, log: [], rpcCalls: [], failures: {}, before: {},
  };
  let nextId = 1;
  let clock = 0;
  /** A new time on every call, in the precision and format PostgREST returns. */
  const now = () => `2026-12-26T12:00:00.${String(++clock).padStart(6, '0')}+00:00`;

  const begin = (operation: string): Result | null => {
    db.log.push(operation);
    db.before[operation]?.();
    const message = db.failures[operation];
    return message ? { data: null, error: { message } } : null;
  };

  const from = (table: string) => {
    const rows = (db.tables[table] ??= []);
    const filters: ((row: Row) => boolean)[] = [];
    let action: () => Row[] = () => rows.filter(matches);
    let operation: string | null = null;
    let one: 'single' | 'maybeSingle' | null = null;
    let returnsRows = true;
    const matches = (row: Row) => filters.every(filter => filter(row));

    const write = (name: string, run: () => Row[]) => {
      operation = `${name} ${table}`;
      action = run;
      returnsRows = false;
      return query;
    };
    const insertRows = (value: Row | Row[]) => [value].flat().map(row => {
      const key = UNIQUE_KEYS[table];
      if (key && rows.some(existing => conflicts(existing, row, key))) throw new Error('duplicate key value');
      const inserted = { id: `${table}-${nextId++}`, ...row };
      rows.push(inserted);
      return inserted;
    });

    const query = {
      select: () => { returnsRows = true; return query; },
      eq: (column: string, value: unknown) => { filters.push(row => row[column] === value); return query; },
      neq: (column: string, value: unknown) => { filters.push(row => row[column] !== value); return query; },
      match: (key: Row) => { filters.push(row => Object.keys(key).every(c => row[c] === key[c])); return query; },
      in: (column: string, values: unknown[]) => {
        filters.push(row => values.includes(row[column]));
        return query;
      },
      order: () => query,
      limit: () => query,
      single: () => { one = 'single'; return query; },
      maybeSingle: () => { one = 'maybeSingle'; return query; },
      insert: (value: Row | Row[]) => write('insert', () => insertRows(value)),
      update: (patch: Row) => write('update', () => rows.filter(matches).map(row => Object.assign(row, patch))),
      delete: () => write('delete', () => {
        const removed = rows.filter(matches);
        db.tables[table] = rows.filter(row => !removed.includes(row));
        return removed;
      }),
      upsert: (value: Row | Row[], options: { onConflict?: string; ignoreDuplicates?: boolean } = {}) =>
        write('upsert', () => {
          const key = options.onConflict ?? 'id';
          if (key !== 'id' && key !== UNIQUE_KEYS[table]) throw new Error('no unique constraint matches ON CONFLICT');
          const values = [value].flat();
          if (!options.ignoreDuplicates && values.some((a, i) => values.slice(0, i).some(b => conflicts(a, b, key)))) {
            throw new Error('ON CONFLICT DO UPDATE command cannot affect row a second time');
          }
          return values.flatMap(added => {
            const existing = rows.find(row => conflicts(row, added, key));
            if (!existing) return insertRows(added);
            return options.ignoreDuplicates ? [] : [Object.assign(existing, added)];
          });
        }),
      then: (resolve: (result: Result) => unknown, reject?: (error: unknown) => unknown) =>
        Promise.resolve().then((): Result => {
          const failure = begin(operation ?? `select ${table}`);
          if (failure) return failure;
          let found: Row[];
          try {
            found = structuredClone(action());
          } catch (error) {
            return { data: null, error: { message: (error as Error).message } };
          }
          if (!returnsRows) return { data: null, error: null };
          if (!one) return { data: found, error: null };
          if (one === 'single' && found.length !== 1) return { data: null, error: { message: 'not one row' } };
          return { data: found[0] ?? null, error: null };
        }).then(resolve, reject),
    };
    return query;
  };

  const jobsOf = (session: unknown, phase: unknown) =>
    db.tables.threat_research_jobs.filter(job => job.session_id === session && job.phase === phase);
  const isActive = (session: unknown, phases: unknown[]) =>
    phases.some(phase => jobsOf(session, phase).some(job => job.status === 'pending' || job.status === 'running'));
  const addJob = (session_id: unknown, phase: unknown, behaviour_id: string | null) => {
    const id = `job-${nextId++}`;
    db.tables.threat_research_jobs.push({ id, session_id, phase, behaviour_id, status: 'pending', attempt_count: 0 });
    return id;
  };

  const rpcs: Record<string, (args: Row) => unknown> = {
    tr_claim_job: ({ p_job_id }) => {
      const job = db.tables.threat_research_jobs.find(row => row.id === p_job_id);
      if (!job || !['pending', 'running'].includes(String(job.status))) return [];
      Object.assign(job, { status: 'running', started_at: now(), attempt_count: Number(job.attempt_count ?? 0) + 1 });
      const { started_at: _notReturned, ...claimed } = structuredClone(job); // the real function leaves it out too
      return [claimed];
    },
    tr_patch_detection: args => {
      const session = db.tables.threat_research_sessions.find(row => row.id === args.p_session_id);
      const opportunity = (session?.tree as ThreatResearchTree | undefined)?.behaviours
        .find(behaviour => behaviour.id === args.p_behaviour_id)?.opportunities
        .find(candidate => candidate.id === args.p_opportunity_id);
      if (opportunity?.detection.id !== args.p_detection_id) return false;
      Object.assign(opportunity!.detection, structuredClone(args.p_patch));
      return true;
    },
    tr_patch_behaviour: args => {
      const session = db.tables.threat_research_sessions.find(row => row.id === args.p_session_id);
      const behaviour = (session?.tree as ThreatResearchTree | undefined)?.behaviours
        .find(candidate => candidate.id === args.p_behaviour_id);
      if (behaviour) Object.assign(behaviour, structuredClone(args.p_patch));
      return behaviour !== undefined;
    },
    threat_research_promote_phase: args => {
      if (isActive(args.p_session_id, [args.p_completed_phase])) return [];
      if (jobsOf(args.p_session_id, args.p_next_phase).length) return [];
      const ids = args.p_behaviour_ids as string[] | null;
      const leaves = ids?.length ? ids : [null]; // an empty list also adds one job, without a behaviour
      return leaves.map(leaf => addJob(args.p_session_id, args.p_next_phase, leaf));
    },
    tr_promote_finalise_if_ready: ({ p_session_id }) => {
      if (isActive(p_session_id, ['detection', 'qa', 'siem_test'])) return { fired: false, reason: 'blocked' };
      if (jobsOf(p_session_id, 'finalise').length) return { fired: false, reason: 'already_exists' };
      return { fired: true, reason: 'gate_cleared', finalise_job_id: addJob(p_session_id, 'finalise', null) };
    },
    tr_consume_budget: () => ({ allowed: true }),
    upsert_rate_limit: () => 1,
  };

  db.client = {
    from,
    rpc: async (name: string, args: Row): Promise<Result> => {
      db.rpcCalls.push({ name, args });
      const failure = begin(`rpc ${name}`);
      return failure ?? { data: rpcs[name]?.(args) ?? null, error: null };
    },
    auth: { getUser: async () => ({ data: { user: { id: userId } }, error: null }) },
  } as never;
  return db;
}
