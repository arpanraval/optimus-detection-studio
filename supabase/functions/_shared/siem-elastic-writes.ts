import type { Json, RuleContent } from './native-siem-model.ts';

/** Every value here was checked against a live Elastic 9.6 detection engine on 2026-12-25. */

export const ELASTIC_RULES_PATH = 'detection_engine/rules';
export const elasticRulePath = (ruleId: string) => `${ELASTIC_RULES_PATH}?rule_id=${encodeURIComponent(ruleId)}`;

/** Optimus query language -> Elastic rule type and `language`. `KQL` is Kusto here, never Kuery. */
const RULE_KINDS: Record<string, { type: string; language: string }> = {
  KUERY: { type: 'query', language: 'kuery' },
  LUCENE: { type: 'query', language: 'lucene' },
  EQL: { type: 'eql', language: 'eql' },
  ESQL: { type: 'esql', language: 'esql' },
};

export function elasticRuleKind(queryLanguage: unknown): { type: string; language: string } {
  const kind = RULE_KINDS[String(queryLanguage ?? '').trim().toUpperCase().replace('ES|QL', 'ESQL')];
  if (!kind) throw new Error(`Elastic rules need a Kuery, Lucene, EQL or ES|QL query, not ${queryLanguage || 'an unknown language'}`);
  return kind;
}

/** Elastic has four lowercase levels. Its default risk score for each is what Kibana fills in. */
const RISK_SCORES: Record<string, number> = { low: 21, medium: 47, high: 73, critical: 99 };

export function elasticSeverity(severity: unknown): string {
  const value = String(severity ?? '').trim().toLowerCase();
  if (value === 'informational') return 'low';
  return value in RISK_SCORES ? value : 'medium';
}

export const elasticRiskScore = (severity: unknown): number => RISK_SCORES[elasticSeverity(severity)];

function riskScore(ruleConfig: Record<string, unknown>): number {
  const value = Number(ruleConfig.riskScore);
  if (ruleConfig.riskScore === undefined || ruleConfig.riskScore === '') return elasticRiskScore(ruleConfig.severity);
  if (!Number.isInteger(value) || value < 0 || value > 100) throw new Error('Risk score must be a whole number from 0 to 100');
  return value;
}

/** The fields a deploy owns: what the rule detects, not how the SIEM team has tuned it. */
function detectionFields(query: string, language: string, ruleConfig: Record<string, unknown>, threat: Json[]) {
  return {
    name: String(ruleConfig.name || 'Optimus Detection'),
    description: String(ruleConfig.description || 'Deployed from Optimus Detection Studio'),
    query, language,
    severity: elasticSeverity(ruleConfig.severity),
    risk_score: riskScore(ruleConfig),
    ...(threat.length ? { threat } : {}),
  };
}

export function elasticCreate(
  ruleId: string, query: string, queryLanguage: unknown, ruleConfig: Record<string, unknown>, threat: Json[],
): Record<string, Json> {
  const kind = elasticRuleKind(queryLanguage);
  const index = (ruleConfig.index as string[] | undefined)?.map(entry => entry.trim()).filter(Boolean);
  return {
    rule_id: ruleId,
    type: kind.type,
    ...detectionFields(query, kind.language, ruleConfig, threat),
    // An ES|QL query names its own source; Elastic accepts `index` there and silently ignores it.
    ...(kind.type === 'esql' ? {} : { index: index?.length ? index : ['logs-*', 'filebeat-*', 'winlogbeat-*'] }),
    interval: String(ruleConfig.interval || '5m'),
    from: String(ruleConfig.from || 'now-6m'),
    max_signals: Number(ruleConfig.maxSignals) || 100,
    enabled: ruleConfig.enabled === true,
    tags: (ruleConfig.tags as string[]) || ['Optimus'],
  };
}

/** Update of a rule Optimus deployed but does not track. State, schedule, index patterns, tags,
 *  actions and exceptions are left out, so PATCH keeps whatever Elastic has. */
export function elasticUntrackedUpdate(
  existing: Record<string, Json>, query: string, queryLanguage: unknown, ruleConfig: Record<string, unknown>, threat: Json[],
): Record<string, Json> {
  const kind = elasticRuleKind(queryLanguage);
  // A threshold rule holds an ordinary Kuery or Lucene query.
  const compatible = existing.type === kind.type || (existing.type === 'threshold' && kind.type === 'query');
  if (!compatible) throw new Error(`This Elastic rule is of type ${existing.type}; a ${queryLanguage} query needs a new rule`);
  return { rule_id: existing.rule_id, ...detectionFields(query, kind.language, ruleConfig, threat) };
}

/** Reviewed update of a tracked rule: only the fields the review shows and lets the user edit. */
export function elasticUpdate(raw: Record<string, Json>, desired: RuleContent): Record<string, Json> {
  if (!['Critical', 'High', 'Medium', 'Low'].includes(desired.severity)) {
    throw new Error('Elastic requires Critical, High, Medium or Low severity');
  }
  if (!/^[1-9]\d*[smh]$/.test(String(desired.config.interval))) {
    throw new Error('Elastic schedules use a number and s, m or h, for example 5m');
  }
  if (typeof desired.config.from !== 'string' || !desired.config.from.trim()) {
    throw new Error('Elastic requires a search window, for example now-6m');
  }
  return {
    rule_id: raw.rule_id, name: desired.name, description: desired.description, query: desired.query,
    severity: desired.severity.toLowerCase(), interval: desired.config.interval, from: desired.config.from,
    ...(desired.enabled !== null && desired.enabled !== raw.enabled ? { enabled: desired.enabled } : {}),
  };
}
