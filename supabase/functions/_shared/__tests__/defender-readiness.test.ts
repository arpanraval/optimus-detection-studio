// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  assessDefenderQuery, checkDefenderColumns, checksFromWarnings, continuousProblems, keyColumnOrder, readinessOf,
  readQueryColumns,
} from '../defender-readiness';

const readiness = (query: string) => assessDefenderQuery(query).readiness;
const failed = (query: string) => assessDefenderQuery(query).checks?.filter(check => !check.ok).map(check => check.code);

describe('readiness of a Defender query', () => {
  it.each([
    ['a plain table', 'DeviceProcessEvents | where FileName == "a.exe"'],
    ['project with every column', 'DeviceEvents | project Timestamp, DeviceId, ReportId, FileName'],
    ['Microsoft\'s own arg_max example',
      'DeviceEvents | summarize (Timestamp, ReportId)=arg_max(Timestamp, ReportId), count() by DeviceId | where count_ > 5'],
    ['arg_max with a star', 'DeviceEvents | summarize arg_max(Timestamp, *) by DeviceId'],
    ['a let table', 'let t = 1d; let hits = DeviceEvents | where Timestamp > ago(t); hits | take 5'],
    ['a cloud app query', 'CloudAppEvents | project Timestamp, ReportId, AccountObjectId'],
    ['TimeGenerated instead of Timestamp', 'CloudAppEvents | project TimeGenerated, ReportId, AccountObjectId'],
    ['words inside text', 'DeviceEvents | where x has "| project a; //" | extend y = \'| summarize\''],
    ['extend, sort and project-away of others', 'DeviceEvents | extend a = 1 | project-away FileName | sort by Timestamp desc'],
    ['a join', 'DeviceEvents | join kind=inner (DeviceInfo | project DeviceId) on DeviceId'],
    ['a user captured by parse', 'CloudAuditEvents | parse kind=regex RawEventData with * "user=" AccountUpn:string " " *'],
    ['a join whose table has a leftanti join', 'CloudAuditEvents | join (DeviceEvents | join kind=leftanti (DeviceInfo) on DeviceId) on ReportId'],
    ['a join with a hint before its kind', 'CloudAuditEvents | join hint.strategy=broadcast kind=inner (DeviceEvents) on ReportId'],
  ])('ready: %s', (_name, query) => expect(readiness(query)).toBe('ready'));

  it.each([
    ['a count per file', 'DeviceEvents | summarize count() by FileName', ['MISSING_ENTITY', 'MISSING_TIMESTAMP', 'MISSING_REPORTID', 'MISSING_DEVICEID']],
    ['a table with no device or user', 'EmailUrlInfo | project Timestamp, ReportId, Url', ['MISSING_ENTITY']],
    ['an outer leftanti join', 'CloudAuditEvents | join kind=leftanti (DeviceEvents) on ReportId', ['MISSING_ENTITY', 'MISSING_DEVICEID']],
    ['a parse that captures no key column', 'EmailUrlInfo | parse Url with "https://" Host "/" *', ['MISSING_ENTITY']],
    ['key column removed', 'CloudAppEvents | project-away Account*', ['MISSING_ENTITY']],
    ['key column renamed', 'CloudAppEvents | project-rename Who = AccountObjectId', ['MISSING_ENTITY']],
  ])('not ready: %s', (_name, query, codes) => {
    expect(readiness(query)).toBe('not_ready');
    expect(failed(query)).toEqual(codes);
  });

  it('can be deployed, with recommendations, when only DeviceName is returned', () => {
    const query = 'DeviceProcessEvents | project Timestamp, DeviceName, FileName';
    expect(readiness(query)).toBe('improve');
    expect(failed(query)).toEqual(['MISSING_REPORTID', 'MISSING_DEVICEID']);
  });

  it.each(['MyFunction() | take 1', 'UnknownTable | take 1', 'DeviceEvents | evaluate bag_unpack(x)', ''])(
    'does not guess: %s', query => {
      expect(readQueryColumns(query)).toBeNull();
      expect(readiness(query)).toBe('unknown');
    });

  it('does not count a file or remote address as what the alert is about', () => {
    const checks = checkDefenderColumns(['Timestamp', 'ReportId', 'FileName', 'RemoteIP'], 'EmailUrlInfo');
    expect(readinessOf(checks)).toBe('not_ready');
  });

  it('gives the same verdict from saved pre-flight warnings', () => {
    const query = 'DeviceProcessEvents | project Timestamp, DeviceName';
    const checks = checkDefenderColumns(['Timestamp', 'DeviceName'], query);
    expect(checksFromWarnings(checks.filter(check => !check.ok), query)).toEqual(checks);
  });
});

describe('Continuous (NRT) rules', () => {
  it('accepts a single supported table', () => expect(continuousProblems('DeviceEvents | where a == "x // y"')).toEqual([]));
  it.each([
    ['DeviceEvents | join DeviceInfo on DeviceId', 'It uses a join.'],
    ['union DeviceEvents, DeviceInfo', 'It uses a union.'],
    ['DeviceEvents // note', 'It contains comments.'],
    ['DeviceTvmSoftwareInventory', 'Continuous rules do not support DeviceTvmSoftwareInventory.'],
  ])('explains %s', (query, problem) => expect(continuousProblems(query)).toContain(problem));
});

it('tries the columns a query returns before the others', () => {
  expect(keyColumnOrder('CloudAppEvents | project AccountObjectId')[0].column).toBe('AccountObjectId');
  expect(keyColumnOrder('MyFunction()')[0].column).toBe('DeviceId');
});
