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

const jobKey = (row: Row) => [row.session_id, row.phase, row.behaviour_id].join('|');

export function makeFakeSupabase(tables: Record<string, Row[]>, userId = 'user-1'): FakeSupabase {
  const db: FakeSupabase = {
    client: undefined as never, tables, log: [], rpcCalls: [], failures: {}, before: {},
  };
  let nextId = 1;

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
      const inserted = { id: `${table}-${nextId++}`, ...row };
      rows.push(inserted);
      return inserted;
    });

    const query = {
      select: () => { returnsRows = true; return query; },
      eq: (column: string, value: unknown) => { filters.push(row => row[column] === value); return query; },
      neq: (column: string, value: unknown) => { filters.push(row => row[column] !== value); return query; },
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
      upsert: (value: Row) => write('upsert', () => {
        const existing = rows.find(row => jobKey(row) === jobKey(value));
        return existing ? [Object.assign(existing, value)] : insertRows(value);
      }),
      then: (resolve: (result: Result) => unknown, reject?: (error: unknown) => unknown) =>
        Promise.resolve().then((): Result => {
          const failure = begin(operation ?? `select ${table}`);
          if (failure) return failure;
          const found = structuredClone(action());
          if (!returnsRows) return { data: null, error: null };
          if (!one) return { data: found, error: null };
          if (one === 'single' && found.length !== 1) return { data: null, error: { message: 'not one row' } };
          return { data: found[0] ?? null, error: null };
        }).then(resolve, reject),
    };
    return query;
  };

  const rpcs: Record<string, (args: Row) => unknown> = {
    tr_claim_job: ({ p_job_id }) => {
      const job = db.tables.threat_research_jobs.find(row => row.id === p_job_id);
      if (!job || !['pending', 'running'].includes(String(job.status))) return [];
      Object.assign(job, { status: 'running', attempt_count: Number(job.attempt_count ?? 0) + 1 });
      return [structuredClone(job)];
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
