import type { Integration } from '@/types/integration';
import type {
  AttackBehaviour, GeneratedDetection, SiemTestResult, ThreatResearchSession,
} from '@/types/threatResearch';

export const DEFENDER = 'Microsoft Defender XDR';

export const siemTest = (over: Partial<SiemTestResult> = {}): SiemTestResult => ({
  status: 'passed', reason: null, siem: DEFENDER, integration_id: 'integration-1', integration_name: 'Production',
  window_days: 30, hit_count: 14, count_is_minimum: false, error_message: null, guidance: null, warnings: [],
  preflight_run_id: 'run-1', tested_at: '2026-12-26T10:00:00Z', fix: null, ...over,
});

export const rejected = (over: Partial<SiemTestResult> = {}) =>
  siemTest({ status: 'query_error', hit_count: null, error_message: "'where' operator: bad column", ...over });

/** The connection that `siemTest` ran in. */
export const connection = (over: Partial<Integration> = {}) => ({
  id: 'integration-1', user_id: 'user-1', provider: 'defender_xdr', name: 'Production', status: 'connected',
  last_tested_at: null, is_default: false, updated_at: '2026-12-01T00:00:00Z', ...over,
}) as Integration;

export const detection = (over: Partial<GeneratedDetection> = {}) => ({
  id: 'd1', name: 'Remote MSHTA', description: 'Finds remote MSHTA', query_language: 'KQL',
  query: 'DeviceProcessEvents | take 1', mitre_technique_ids: ['T1218.005'], tactic: 'execution',
  suggested_severity: 'High', suggested_detection_type: 'Detection', feasibility: 'covered', feasibility_notes: '',
  citations: [], covers_behaviour_ids: ['b1'], qa: null, saved_detection_id: null, archived: false, ...over,
}) as GeneratedDetection;

export const behaviour = (det: GeneratedDetection) => ({
  id: 'b1', title: 'MSHTA abuse', narrative_description: '', tactic: 'execution', mitre_technique_ids: [],
  data_sources: [], artefacts: [], citations: [], deep_dive: null, library_match: null,
  opportunities: [{ id: 'o1', title: 'Remote script', description: '', detection: det }],
}) as AttackBehaviour;

export const session = (det: GeneratedDetection, over: Partial<ThreatResearchSession> = {}) => ({
  id: 'session-1', user_id: 'user-1', status: 'completed', input_text: 'MSHTA', failure_reason: null,
  tree: {
    subject: { subject: 'MSHTA', classification: 'technique', brief: '', intel_summary: {}, citations: [] },
    preflight: null, behaviours: [behaviour(det)], open_questions: [],
  },
  ...over,
}) as ThreatResearchSession;
