/** What Microsoft Defender XDR asks of a query before it can run as a custom detection.
 *  Pure: the edge functions, Vitest and the browser import it.
 *  https://learn.microsoft.com/en-us/defender-xdr/custom-detection-rules (read 2026-12-28) */

/** Columns that identify the device, mailbox or user an alert is about, best first. A query must return
 *  one. `identifier` is the name Graph uses for it. Microsoft also lists SenderObjectId and
 *  InitiatingProcessAccountSid, but Graph has no identifier for them, so a rule cannot be created on those. */
export const DEFENDER_KEY_COLUMNS = [
  { column: 'DeviceId', asset: 'Device', identifier: 'deviceId' },
  { column: 'DeviceName', asset: 'Device', identifier: 'deviceName' },
  { column: 'RemoteDeviceName', asset: 'Device', identifier: 'remoteDeviceName' },
  { column: 'AccountObjectId', asset: 'User', identifier: 'accountObjectId' },
  { column: 'AccountSid', asset: 'User', identifier: 'accountSid' },
  { column: 'AccountUpn', asset: 'User', identifier: 'accountUpn' },
  { column: 'InitiatingProcessAccountUpn', asset: 'User', identifier: 'initiatingProcessAccountUpn' },
  { column: 'RecipientEmailAddress', asset: 'Mailbox', identifier: 'recipientEmailAddress' },
  { column: 'SenderFromAddress', asset: 'Mailbox', identifier: 'senderFromAddress' },
  { column: 'SenderMailFromAddress', asset: 'Mailbox', identifier: 'senderMailFromAddress' },
  { column: 'RecipientObjectId', asset: 'User', identifier: 'recipientObjectId' },
] as const;
export type DefenderKeyColumn = (typeof DEFENDER_KEY_COLUMNS)[number];

export const MISSING_KEY_COLUMN =
  'Defender needs a column that says which device, user or mailbox the alert is about. ' +
  'Return at least one of: DeviceId, DeviceName, AccountObjectId, AccountSid, AccountUpn or RecipientEmailAddress.';

/** Microsoft's column requirements in one sentence, for every prompt that has AI write Defender KQL. */
export const DEFENDER_DETECTION_REQUIREMENT =
  'Microsoft\'s requirements for using a Defender XDR query as a custom detection: the results return ' +
  '`Timestamp` or `TimeGenerated`; `DeviceId` and `ReportId` for Microsoft Defender for Endpoint tables, or ' +
  '`Timestamp` and `ReportId` from the same event for other Defender tables; and one column that identifies the ' +
  `impacted asset (${DEFENDER_KEY_COLUMNS.map(({ column }) => `\`${column}\``).join(', ')}).`;

const T = 'Timestamp TimeGenerated';
const ENDPOINT = `${T} ReportId DeviceId DeviceName InitiatingProcessAccountUpn`;
const IDENTITY = `${T} ReportId DeviceName AccountObjectId AccountSid AccountUpn`;
/** The columns this check looks at, per table, from the schema imported into `defender_xdr_columns`. */
const TABLES: Record<string, string> = {
  AlertEvidence: `${T} DeviceId DeviceName AccountObjectId AccountSid AccountUpn`,
  AlertInfo: T,
  BehaviorEntities: `${T} DeviceId DeviceName AccountObjectId AccountSid AccountUpn`,
  BehaviorInfo: `${T} DeviceId AccountObjectId AccountUpn`,
  CampaignInfo: `${T} ReportId RecipientEmailAddress`,
  CloudAppEvents: `${T} ReportId AccountObjectId`,
  CloudAuditEvents: `${T} ReportId`,
  CloudProcessEvents: T,
  CloudStorageAggregatedEvents: `${T} ReportId AccountObjectId AccountUpn`,
  DeviceEvents: `${ENDPOINT} AccountSid RemoteDeviceName`,
  DeviceFileCertificateInfo: `${T} ReportId DeviceId DeviceName`,
  DeviceFileEvents: ENDPOINT,
  DeviceImageLoadEvents: ENDPOINT,
  DeviceInfo: `${T} ReportId DeviceId DeviceName`,
  DeviceLogonEvents: `${ENDPOINT} AccountSid RemoteDeviceName`,
  DeviceNetworkEvents: ENDPOINT,
  DeviceNetworkInfo: `${T} ReportId DeviceId DeviceName`,
  DeviceProcessEvents: `${ENDPOINT} AccountObjectId AccountSid AccountUpn`,
  DeviceRegistryEvents: ENDPOINT,
  DeviceTvmSecureConfigurationAssessment: `${T} DeviceId DeviceName`,
  DeviceTvmSecureConfigurationAssessmentKB: T,
  DeviceTvmSoftwareInventory: 'TimeGenerated DeviceId DeviceName',
  DeviceTvmSoftwareVulnerabilities: 'TimeGenerated DeviceId DeviceName',
  DeviceTvmSoftwareVulnerabilitiesKB: T,
  EmailAttachmentInfo: `${T} ReportId RecipientEmailAddress RecipientObjectId SenderFromAddress`,
  EmailEvents: `${T} ReportId RecipientEmailAddress RecipientObjectId SenderFromAddress SenderMailFromAddress`,
  EmailPostDeliveryEvents: `${T} ReportId RecipientEmailAddress SenderFromAddress`,
  EmailUrlInfo: `${T} ReportId`,
  EntraIdSignInEvents: `${T} ReportId DeviceName AccountObjectId AccountUpn`,
  FileMaliciousContentInfo: `${T} ReportId`,
  IdentityAccountInfo: `${T} ReportId AccountUpn`,
  IdentityDirectoryEvents: IDENTITY,
  IdentityEvents: `${T} ReportId AccountUpn`,
  IdentityLogonEvents: IDENTITY,
  IdentityQueryEvents: IDENTITY,
  MessageEvents: `${T} ReportId`,
  MessagePostDeliveryEvents: `${T} ReportId`,
  MessageUrlInfo: `${T} ReportId`,
  OAuthAppInfo: `${T} ReportId`,
  UrlClickEvents: `${T} ReportId AccountUpn`,
};

/** Tables Microsoft supports for Continuous (NRT) rules on Defender data. */
const CONTINUOUS_TABLES = new Set([
  'AlertEvidence', 'CloudAppEvents', 'DeviceEvents', 'DeviceFileCertificateInfo', 'DeviceFileEvents',
  'DeviceImageLoadEvents', 'DeviceLogonEvents', 'DeviceNetworkEvents', 'DeviceNetworkInfo', 'DeviceInfo',
  'DeviceProcessEvents', 'DeviceRegistryEvents', 'EmailAttachmentInfo', 'EmailEvents', 'EmailPostDeliveryEvents',
  'EmailUrlInfo', 'IdentityDirectoryEvents', 'IdentityLogonEvents', 'IdentityQueryEvents', 'UrlClickEvents',
]);

// ---------------------------------------------------------------------------
// Reading a query's output columns without running it
// ---------------------------------------------------------------------------

/** Removes comments and empties strings, so their contents are never read as KQL. */
function withoutText(query: string): { code: string; hasComments: boolean } {
  let hasComments = false;
  const code = query.replace(
    /```[\s\S]*?```|@"(?:[^"]|"")*"|@'(?:[^']|'')*'|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\/\/[^\n]*/g,
    (match) => {
      if (match.startsWith('//')) { hasComments = true; return ' '; }
      return '""';
    },
  );
  return { code, hasComments };
}

/** Splits on a one-character separator that is not inside brackets. */
function split(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if ('([{'.includes(text[i])) depth++;
    else if (')]}'.includes(text[i])) depth--;
    else if (text[i] === separator && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
  }
  return [...parts, text.slice(start)].map((part) => part.trim());
}

const NAME = /^[A-Za-z_]\w*$/;

/** `(…)` at the start of the text, without its brackets. */
function leadingGroup(text: string): string | null {
  if (!text.startsWith('(')) return null;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return text.slice(1, i);
  }
  return null;
}

/** Splits `Name = expression`; a comparison is not an assignment. */
function assignment(item: string): { names: string[]; value: string } | null {
  const match = /^(\([^()]*\)|[A-Za-z_]\w*)\s*=(?![=~])\s*([\s\S]*)$/.exec(item);
  if (!match) return null;
  const names = match[1].startsWith('(') ? split(match[1].slice(1, -1), ',') : [match[1]];
  return { names, value: match[2] };
}

type Columns = Set<string>;
interface Scope { lets: Map<string, string>; depth: number }

/** The tracked columns an expression returns, or null when that cannot be told from the text. */
function read(expression: string, scope: Scope): Columns | null {
  if (scope.depth > 20) return null;
  const [source, ...operators] = split(expression, '|');
  let columns = readSource(source, { ...scope, depth: scope.depth + 1 });
  for (const operator of operators) {
    if (!columns) return null;
    columns = apply(operator, columns, { ...scope, depth: scope.depth + 1 });
  }
  return columns;
}

function readSource(source: string, scope: Scope): Columns | null {
  const text = source.trim();
  const group = leadingGroup(text);
  if (group !== null) return group.length + 2 === text.length ? read(group, scope) : null;
  const materialized = /^materialize\s*(\([\s\S]*\))$/.exec(text);
  if (materialized) return read(materialized[1].slice(1, -1), scope);
  if (/^union\b/.test(text)) return readUnion(text.slice(5), scope);
  if (!NAME.test(text)) return null;
  const definition = scope.lets.get(text);
  if (definition !== undefined) return read(definition, scope);
  return Object.hasOwn(TABLES, text) ? new Set(TABLES[text].split(' ')) : null;
}

function readUnion(text: string, scope: Scope): Columns | null {
  const all: Columns = new Set();
  const tables = text.replace(/^\s*(?:(?:kind|withsource|isfuzzy)\s*=\s*\w+\s*)+/, '');
  for (const table of split(tables, ',')) {
    const columns = read(table, scope);
    if (!columns) return null;
    columns.forEach((column) => all.add(column));
  }
  return all;
}

/** Column names given by a list such as `A, B = x, bin(Timestamp, 1h)`. */
function listed(text: string): string[] {
  return split(text, ',').flatMap((item) => {
    const assigned = assignment(item);
    if (assigned) return assigned.names;
    const binned = /^bin\s*\(\s*([A-Za-z_]\w*)\s*,/.exec(item);
    return binned ? [binned[1]] : [item];
  });
}

const pattern = (text: string) => new RegExp(`^${text.trim().replace(/[^\w*]/g, '').replace(/\*/g, '.*')}$`);

function apply(operator: string, columns: Columns, scope: Scope): Columns | null {
  const [, name, rest] = /^([A-Za-z][\w-]*)([\s\S]*)$/.exec(operator.trim()) ?? [];
  if (!name) return null;
  const text = rest.trim();
  switch (name) {
    case 'where': case 'filter': case 'take': case 'limit': case 'sample': case 'sort': case 'order': case 'top':
    case 'serialize': case 'as': case 'project-reorder':
      return columns;
    case 'parse': case 'parse-where': {
      // `parse Text with * "user=" AccountUpn:string " " *` adds the names it captures.
      const captured = /\bwith\b([\s\S]*)$/.exec(text)?.[1];
      if (captured === undefined) return null;
      return new Set([...columns, ...(captured.replace(/:\s*\w+/g, '').match(/[A-Za-z_]\w*/g) ?? [])]);
    }
    case 'extend': case 'mv-expand':
      return new Set([...columns, ...split(text, ',').flatMap((item) => assignment(item)?.names ?? [])]);
    case 'project':
      return new Set(listed(text));
    case 'distinct':
      return text === '*' ? columns : new Set(listed(text));
    case 'project-away': {
      const away = split(text, ',').map(pattern);
      return new Set([...columns].filter((column) => !away.some((p) => p.test(column))));
    }
    case 'project-keep': {
      const keep = split(text, ',').map(pattern);
      return new Set([...columns].filter((column) => keep.some((p) => p.test(column))));
    }
    case 'project-rename': {
      const renamed = new Set(columns);
      for (const item of split(text, ',')) {
        const assigned = assignment(item);
        if (!assigned) return null;
        renamed.delete(assigned.value.trim());
        renamed.add(assigned.names[0]);
      }
      return renamed;
    }
    case 'summarize': return summarize(text, columns);
    case 'join': case 'lookup': return join(text, columns, scope);
    case 'union': {
      const others = readUnion(text, scope);
      return others && new Set([...columns, ...others]);
    }
    case 'count': return new Set(['Count']);
    // evaluate, invoke, mv-apply, make-series and others can change the columns in ways the text does not show.
    default: return null;
  }
}

function summarize(text: string, input: Columns): Columns {
  // `by` outside brackets separates the results from the groups.
  let depth = 0;
  let by = -1;
  for (let i = 0; i < text.length && by < 0; i++) {
    if (text[i] === '(' || text[i] === '[') depth++;
    else if (text[i] === ')' || text[i] === ']') depth--;
    else if (depth === 0 && /^by\b/.test(text.slice(i, i + 3)) && !/\w/.test(text[i - 1] ?? ' ')) by = i;
  }
  const results = by < 0 ? text : text.slice(0, by);
  const output: Columns = new Set(by < 0 ? [] : listed(text.slice(by + 2)));
  for (const item of split(results, ',')) {
    const assigned = assignment(item);
    assigned?.names.forEach((column) => output.add(column));
    const picked = /^(arg_max|arg_min|take_any|any)\s*\(([\s\S]*)\)$/.exec((assigned?.value ?? item).trim());
    // `(A, B) = arg_max(…)` names every column it returns.
    if (!picked || (assigned && assigned.names.length > 1)) continue;
    const args = split(picked[2], ',');
    if (assigned) args.shift();
    for (const arg of args) {
      if (arg === '*') input.forEach((column) => output.add(column));
      else if (NAME.test(arg)) output.add(arg);
    }
  }
  return output;
}

function join(text: string, left: Columns, scope: Scope): Columns | null {
  // Only the options before the table belong to this join; the table may contain joins of its own.
  const options = /^(?:[\w.]+\s*=\s*\w+\s*)*/.exec(text)![0];
  const kind = /\bkind\s*=\s*(\w+)/.exec(options)?.[1] ?? 'innerunique';
  if (/^left(anti|antisemi|semi)$|^anti$/.test(kind)) return left;
  const other = text.slice(options.length);
  const group = leadingGroup(other);
  const right = read(group ?? (/^[A-Za-z_]\w*/.exec(other)?.[0] ?? ''), scope);
  if (/^right(anti|antisemi|semi)$/.test(kind)) return right;
  return right && new Set([...left, ...right]);
}

/** The columns a KQL query returns, as far as this check needs them; null when the text does not settle it. */
export function readQueryColumns(query: string): string[] | null {
  const lets = new Map<string, string>();
  let main: string | null = null;
  for (const statement of split(withoutText(query).code, ';').filter(Boolean)) {
    const definition = /^let\s+([A-Za-z_]\w*)\s*=\s*([\s\S]+)$/.exec(statement);
    if (definition) lets.set(definition[1], definition[2].trim());
    else main = statement;
  }
  const columns = main && read(main, { lets, depth: 0 });
  return columns ? [...columns] : null;
}

/** The Defender tables named anywhere in a query. */
export function defenderTables(query: string): string[] {
  const words = new Set(withoutText(query).code.match(/\b[A-Z]\w+\b/g) ?? []);
  return Object.keys(TABLES).filter((table) => words.has(table));
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

export type DefenderCheckCode = 'MISSING_ENTITY' | 'MISSING_TIMESTAMP' | 'MISSING_REPORTID' | 'MISSING_DEVICEID';
export interface DefenderCheck {
  code: DefenderCheckCode;
  /** A required check stops the deployment; a recommended one only makes the alert less useful. */
  required: boolean;
  label: string;
  ok: boolean;
  /** What is wrong and how to fix it. */
  message: string;
}
export type DefenderReadiness = 'ready' | 'improve' | 'not_ready' | 'unknown';

/** The checks for a query, given the codes that failed. */
function checksFor(query: string, failed: (code: DefenderCheckCode) => boolean): DefenderCheck[] {
  const check = (code: DefenderCheckCode, required: boolean, label: string, message: string): DefenderCheck =>
    ({ code, required, label, ok: !failed(code), message });
  const endpoint = defenderTables(query).some((table) => table.startsWith('Device'));
  return [
    check('MISSING_ENTITY', true, 'Identifies a device, user or mailbox', MISSING_KEY_COLUMN),
    check('MISSING_TIMESTAMP', false, 'Returns the event time',
      'Without Timestamp, alerts show the search window instead of when the event happened.'),
    check('MISSING_REPORTID', false, 'Returns ReportId',
      'Without ReportId, Defender cannot link the alert to its original event.'),
    ...(endpoint ? [check('MISSING_DEVICEID', false, 'Returns DeviceId',
      'Without DeviceId, alerts may miss their device group and process tree.')] : []),
  ];
}

export function checkDefenderColumns(columns: string[], query: string): DefenderCheck[] {
  const returned = new Set(columns);
  return checksFor(query, (code) => {
    switch (code) {
      case 'MISSING_ENTITY': return !DEFENDER_KEY_COLUMNS.some(({ column }) => returned.has(column));
      case 'MISSING_TIMESTAMP': return !returned.has('Timestamp') && !returned.has('TimeGenerated');
      case 'MISSING_REPORTID': return !returned.has('ReportId');
      case 'MISSING_DEVICEID': return !returned.has('DeviceId');
    }
  });
}

/** Rebuilds the checks from the warnings saved with a pre-flight run. */
export function checksFromWarnings(warnings: { code: string }[], query: string): DefenderCheck[] {
  return checksFor(query, (code) => warnings.some((warning) => warning.code === code));
}

export function readinessOf(checks: DefenderCheck[] | null): DefenderReadiness {
  if (!checks) return 'unknown';
  if (checks.some((check) => check.required && !check.ok)) return 'not_ready';
  return checks.every((check) => check.ok) ? 'ready' : 'improve';
}

/** An instant check from the query text alone. `checks` is null when only running the query can tell. */
export function assessDefenderQuery(query: string): { readiness: DefenderReadiness; checks: DefenderCheck[] | null } {
  const columns = readQueryColumns(query);
  const checks = columns && checkDefenderColumns(columns, query);
  return { readiness: readinessOf(checks), checks };
}

/** Why a query cannot run as a Continuous (NRT) rule. Empty means nothing was found against it. */
export function continuousProblems(query: string): string[] {
  const { code, hasComments } = withoutText(query);
  const tables = defenderTables(query);
  const unsupported = tables.filter((table) => !CONTINUOUS_TABLES.has(table));
  return [
    /\bjoin\b|\blookup\b/.test(code) && 'It uses a join.',
    /\bunion\b/.test(code) && 'It uses a union.',
    /\bexternaldata\b/.test(code) && 'It uses externaldata.',
    tables.length > 1 && 'It reads more than one table.',
    unsupported.length > 0 && `Continuous rules do not support ${unsupported.join(', ')}.`,
    hasComments && 'It contains comments.',
  ].filter((problem): problem is string => !!problem);
}

/** Key columns to try in turn: those the query seems to return first, then the rest. */
export function keyColumnOrder(query: string): DefenderKeyColumn[] {
  const columns = new Set(readQueryColumns(query) ?? []);
  return [
    ...DEFENDER_KEY_COLUMNS.filter(({ column }) => columns.has(column)),
    ...DEFENDER_KEY_COLUMNS.filter(({ column }) => !columns.has(column)),
  ];
}
