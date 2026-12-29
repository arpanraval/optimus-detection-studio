import type { IntegrationProvider } from '../types';

/**
 * Per-provider default rule configuration. Used by both single-rule deploy
 * (DeployDetectionModal) and pack deploy (PackDeployPickerModal) via the
 * shared ProviderRuleConfigForm component.
 */
export function getDefaultRuleConfig(provider: IntegrationProvider): Record<string, unknown> {
  switch (provider) {
    case 'splunk':
      return {
        cronSchedule: '*/5 * * * *',
        earliestTime: '-5m@m',
        latestTime: 'now',
        alertActions: ['notable'],
        securityDomain: 'endpoint',
        enableNotable: true,
        enableRba: false,
        riskScore: 50,
        riskMessage: '',
        drilldownSearch: '',
      };
    case 'sentinel':
      return {
        ruleType: 'Scheduled',
        queryFrequency: 'PT1H',
        queryPeriod: 'PT1H',
        triggerOperator: 'GreaterThan',
        triggerThreshold: 0,
        severity: 'Medium',
        suppressionDuration: 'PT1H',
        suppressionEnabled: false,
        eventGrouping: 'AlertPerResult',
        createIncident: true,
        groupAlerts: false,
        enabled: false,
        tactics: [],
        techniques: [],
      };
    case 'defender_xdr':
      return { frequency: '24H', severity: 'Medium', category: 'SuspiciousActivity', enabled: false };
    case 'elastic':
      return {
        // Type and language come from the query; an unset risk score follows the severity.
        index: ['logs-*', 'filebeat-*', 'winlogbeat-*'],
        enabled: false,
        interval: '5m',
        from: 'now-6m',
        maxSignals: 100,
        tags: ['Optimus'],
      };
    case 'crowdstrike':
      return {
        severity: 50,
        outcome: 'detection',
        lookback: '1h0m',
        schedule: '@every 1h0m',
        triggerMode: 'summary',
        status: 'inactive',
      };
    default:
      return {};
  }
}

/** What integration-ops does with these settings when it creates a rule, including unset ones. */
export function createsEnabledRules(provider: string, config: Record<string, unknown>): boolean {
  switch (provider) {
    case 'splunk': return true; // the saved search is created without a `disabled` flag
    case 'defender_xdr': return config.enabled !== false;
    case 'crowdstrike': return config.status === 'active';
    case 'chronicle': return false; // the rule is never switched live on create
    default: return config.enabled === true; // Sentinel and Elastic
  }
}
