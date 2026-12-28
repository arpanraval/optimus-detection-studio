import type { DiffLine } from '../components/siem/QueryDiff';

/** Longer than any run is allowed to take, so a run still "running" after this has stopped. */
const LONGEST_RUN_MS = 10 * 60 * 1000;

/** A run whose browser tab closed is never marked as ended. Read it as timed out. */
export function endStaleRun<T extends { status: string; created_at: string; error_message: string | null }>(
  run: T, now = Date.now(),
): T {
  return run.status === 'running' && now - Date.parse(run.created_at) > LONGEST_RUN_MS
    ? { ...run, status: 'failed', error_message: 'timeout' } : run;
}

/** True when every level leaves the same number of matches, so that number cannot help choose one. */
export function levelsMatch(refinements: { measured_hit_count: number }[]): boolean {
  return refinements.length > 1
    && refinements.every((r) => r.measured_hit_count === refinements[0].measured_hit_count);
}

/** The first point of the agent's text, for a one-line summary. */
export function firstPoint(text: string): string {
  const line = text.trim().split(/\r?\n/).find((part) => part.trim()) ?? '';
  return line.replace(/^\s*[-*]\s+/, '').split(/(?<=[.!?])\s+(?=[A-Z])/)[0].replace(/\*\*|`/g, '').trim();
}

/** The refined query in pieces, with what the original does not have marked as added. */
export function markAdditions(original: string, refined: string): DiffLine[] {
  const split = (query: string) => query.match(/\s+|[\w.*-]+|[^\s\w]/g) ?? [];
  const a = split(original);
  const b = split(refined);
  // The table grows with both lengths; past this the text is shown unmarked.
  if (a.length * b.length > 4_000_000) return [{ text: refined, kind: 'same' }];
  const lcs = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const pieces: DiffLine[] = [];
  const add = (text: string, kind: DiffLine['kind']) => {
    const last = pieces[pieces.length - 1];
    if (last && (last.kind === kind || (kind === 'same' && !text.trim() && last.kind === 'added'))) last.text += text;
    else pieces.push({ text, kind });
  };
  let i = 0;
  let j = 0;
  while (j < b.length) {
    if (i < a.length && a[i] === b[j]) { add(b[j], 'same'); i++; j++; }
    else if (i < a.length && lcs[i + 1][j] >= lcs[i][j + 1]) i++;
    else { add(b[j], b[j].trim() ? 'added' : 'same'); j++; }
  }
  return pieces;
}
