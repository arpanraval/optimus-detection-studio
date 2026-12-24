import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { getDefaultRuleConfig } from '../../../lib/providerRuleConfigDefaults';
import { ruleSettingRows } from '../../siem/ruleSettings';
import { ProviderRuleConfigForm } from '../ProviderRuleConfigForm';

let config: Record<string, unknown>;
function Form(props: { updating?: boolean; packMode?: boolean; queryLanguage?: string }) {
  const [ruleConfig, setRuleConfig] = useState<Record<string, unknown>>({ ...getDefaultRuleConfig('elastic'), riskScore: 73 });
  config = ruleConfig;
  return <ProviderRuleConfigForm provider="elastic" ruleConfig={ruleConfig} onChange={setRuleConfig} {...props} />;
}

describe('Elastic rule configuration', () => {
  it('creates disabled by default and edits index patterns and risk score', () => {
    render(<Form queryLanguage="Kuery" />);
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
    fireEvent.change(screen.getByLabelText(/index patterns/i), { target: { value: 'logs-a, logs-b' } });
    fireEvent.change(screen.getByLabelText(/risk score/i), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('checkbox'));
    expect(config).toMatchObject({ index: ['logs-a', ' logs-b'], riskScore: 0, enabled: true });
  });

  it('offers no index for ES|QL, and no per-rule risk score for a pack', () => {
    const { unmount } = render(<Form queryLanguage="ESQL" />);
    expect(screen.queryByLabelText(/index patterns/i)).toBeNull();
    unmount();
    render(<Form packMode />);
    expect(screen.queryByLabelText(/risk score/i)).toBeNull();
  });

  it('does not offer settings an update leaves alone', () => {
    render(<Form updating />);
    expect(screen.queryByLabelText(/run every/i)).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByText(/stay as they are in Elastic/)).toBeTruthy();
  });

  it('shows the ATT&CK mapping and search window of a tracked rule', () => {
    const rows = ruleSettingRows({ name: 'R', description: '', query: 'a:b', language: 'Lucene', severity: 'High', enabled: false,
      config: { interval: '5m', from: 'now-6m', threat: [{ tactic: { id: 'TA0002', name: 'Execution' },
        technique: [{ id: 'T1059', subtechnique: [{ id: 'T1059.001' }] }] }] } });
    const value = (label: string) => rows.find((row) => row.label === label)?.value;
    expect(value('ATT&CK tactic')).toBe('Execution');
    expect(value('ATT&CK technique')).toBe('T1059, T1059.001');
    expect(value('Search window')).toBe('now-6m');
  });
});
