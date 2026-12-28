import { Select } from '@/components/ui/Select';
import React, { useEffect, useId, useRef, useState } from 'react';
import { Icon } from '../Icon';
import { Button } from '../ui/Button';
import type {
  Integration,
  IntegrationProvider,
  ConnectionTestResult,
} from '../../types';
import { integrationService } from '../../lib/integrationService';
import { useBeforeUnload } from '../../hooks/useBeforeUnload';
import {
  PROVIDER_FIELDS,
  PROVIDER_SETUP_GUIDES,
  PROVIDER_CATEGORY,
  isFieldVisible,
  validateConnectionForm,
  getAuthType,
  buildConfig,
  buildCredentials,
  getDefaultFormValues,
  getEditFormValues,
  buildEditConfig,
  validateConnectionEdit,
  type IntegrationFieldDef,
} from '../../lib/integrationFormConfig';

// =============================================================================
// Setup Guide Accordion
// =============================================================================

const SetupGuideAccordion: React.FC<{ provider: string }> = ({ provider }) => {
  const guide = PROVIDER_SETUP_GUIDES[provider];
  const [expanded, setExpanded] = useState(false);

  if (!guide) return null;

  return (
    <div className="rounded-lg border border-outline-variant/10 bg-surface-container-high overflow-hidden">
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center gap-2 px-3 py-2.5 text-left hover:bg-surface-container-highest/50 transition-colors"
      >
        <Icon name="info" className="w-3.5 h-3.5 text-primary shrink-0" />
        <span className="text-xs font-medium text-on-surface flex-1">Setup Guide</span>
        <Icon
          name={expanded ? 'chevron-down' : 'chevron-right'}
          className="w-3.5 h-3.5 text-on-surface-variant shrink-0"
        />
      </button>

      {!expanded && (
        <p className="px-3 pb-2.5 -mt-1 text-xs text-on-surface-variant">{guide.summary}</p>
      )}

      {expanded && (
        <div className="px-3 pb-3 space-y-2.5">
          <p className="text-xs text-on-surface-variant">{guide.summary}</p>

          <ol className="list-decimal list-inside space-y-1">
            {guide.steps.map((step, i) => (
              <li key={i} className="text-xs text-on-surface-variant leading-relaxed">
                {step}
              </li>
            ))}
          </ol>

          {guide.permissions && guide.permissions.length > 0 && (
            <div>
              <p className="text-[10px] font-medium text-on-surface-variant/70 uppercase tracking-wider mb-1">
                Required permissions
              </p>
              <ul className="space-y-0.5">
                {guide.permissions.map((perm, i) => (
                  <li key={i} className="text-xs text-on-surface-variant flex items-start gap-1.5">
                    <span className="text-on-surface-variant/50 mt-px">&#8226;</span>
                    <code className="font-mono text-[11px]">{perm}</code>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {guide.notes && guide.notes.length > 0 && (
            <div className="space-y-1">
              {guide.notes.map((note, i) => (
                <p key={i} className="text-xs text-on-surface-variant flex items-start gap-1.5">
                  <span className="shrink-0 mt-px">&#128161;</span>
                  <span>{note}</span>
                </p>
              ))}
            </div>
          )}

          {guide.docsUrl && (
            <a
              href={guide.docsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-xs text-primary hover:text-primary/80 transition-colors"
            >
              <Icon name="external-link" className="w-3 h-3" />
              View documentation
            </a>
          )}
        </div>
      )}
    </div>
  );
};

// =============================================================================
// ConnectionSetupInline
// =============================================================================

interface ConnectionSetupInlineProps {
  provider: IntegrationProvider;
  providerDisplayName: string;
  /** If provided, we're editing this saved connection */
  integration?: Integration;
  /** True when adding a second+ connection for the same provider */
  isAdditionalConnection?: boolean;
  onConnected: () => void;
  onCancel: () => void;
  /** The saved record changed while this form stays open, or after it closed, so the parent should reload it */
  onSaved?: () => void;
}

export const ConnectionSetupInline: React.FC<ConnectionSetupInlineProps> = ({
  provider,
  providerDisplayName,
  integration,
  isAdditionalConnection,
  onConnected,
  onCancel,
  onSaved,
}) => {
  const nameId = useId();
  const [initialValues] = useState<Record<string, string | number | boolean>>(
    () => integration ? getEditFormValues(integration) : getDefaultFormValues(provider)
  );
  const [formValues, setFormValues] = useState(initialValues);
  // What the server holds now: a save that fails its test leaves this form open.
  const [savedIntegration, setSavedIntegration] = useState(integration);
  const [integrationName, setIntegrationName] = useState(
    integration ? '' : isAdditionalConnection ? '' : `${providerDisplayName} Production`
  );
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdIntegrationId, setCreatedIntegrationId] = useState<string | null>(
    integration?.id || null
  );

  // A save can outlive the form (tab switch, closed panel).
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const fields = PROVIDER_FIELDS[provider] || [];
  const isEditMode = !!integration;

  // Warn on refresh when credentials form has been touched
  const hasFormContent = Object.entries(formValues).some(([key, v]) =>
    typeof v === 'string' && v.trim().length > 0 && (!isEditMode || v !== initialValues[key])
  );
  useBeforeUnload(hasFormContent);

  /** The edit as sent to the server. No credentials when every credential field is blank. */
  const editRequest = (saved: Integration) => {
    const entered = buildCredentials(provider, formValues);
    const credentials = Object.values(entered).some(value => value.trim()) ? entered : undefined;
    return { config: buildEditConfig(saved, formValues, initialValues) as any, credentials };
  };

  const handleTestConnection = async () => {
    const formError = savedIntegration
      ? validateConnectionEdit(savedIntegration, formValues, initialValues)
      : validateConnectionForm(provider, formValues);
    if (formError) {
      setTestResult(null);
      setError(formError);
      return;
    }
    setTesting(true);
    setError(null);
    setTestResult(null);

    try {
      if (savedIntegration) {
        // Testing an edit saves nothing.
        const { config, credentials } = editRequest(savedIntegration);
        setTestResult(await integrationService.testConnectionDraft(savedIntegration.id, config, credentials));
        return;
      }

      let integrationId = createdIntegrationId;
      if (!integrationId) {
        const integration = await integrationService.createIntegration({
          provider,
          name: integrationName || `${providerDisplayName} Production`,
          category: PROVIDER_CATEGORY[provider] || 'siem',
          config: buildConfig(provider, formValues) as any,
          authType: getAuthType(provider, formValues),
          credentials: buildCredentials(provider, formValues),
        });
        integrationId = integration.id;
        setCreatedIntegrationId(integrationId);
      } else {
        await integrationService.updateCredentials(
          integrationId,
          buildConfig(provider, formValues) as any,
          buildCredentials(provider, formValues)
        );
      }

      const result = await integrationService.testConnection(integrationId);
      setTestResult(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Connection test failed');
    } finally {
      setTesting(false);
    }
  };

  const saveEdit = async (saved: Integration) => {
    const formError = validateConnectionEdit(saved, formValues, initialValues);
    setTestResult(null);
    setError(formError);
    if (formError) return;
    setSaving(true);
    try {
      const { config, credentials } = editRequest(saved);
      const updated = await integrationService.updateCredentials(
        saved.id,
        config,
        credentials,
        undefined,
        credentials ? getAuthType(provider, formValues) : undefined,
        saved.config
      );
      setSavedIntegration(updated);
      // Now, not on close: the parent must never reopen this form with the old settings.
      onSaved?.();

      try {
        const result = await integrationService.testConnection(saved.id);
        if (result.success || result.code === 'TEST_NOT_SUPPORTED') {
          // A form that is gone must not close whichever form is open now.
          if (mounted.current) onConnected();
          else onSaved?.();
          return;
        }
        setTestResult(result);
        setError('Saved, but the connection test failed.');
        // The test changed the status.
        if (mounted.current) onSaved?.();
      } catch (err) {
        if (mounted.current) onSaved?.();
        setError(`Saved, but the connection test failed. ${err instanceof Error ? err.message : ''}`.trim());
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save');
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async () => {
    if (savedIntegration) return saveEdit(savedIntegration);
    const formError = !createdIntegrationId && validateConnectionForm(provider, formValues);
    if (formError) {
      setError(formError);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      if (!createdIntegrationId) {
        // Create integration if not yet created (user clicked Save before Test)
        const integration = await integrationService.createIntegration({
          provider,
          name: integrationName || `${providerDisplayName} Production`,
          category: PROVIDER_CATEGORY[provider] || 'siem',
          config: buildConfig(provider, formValues) as any,
          authType: getAuthType(provider, formValues),
          credentials: buildCredentials(provider, formValues),
        });
        setCreatedIntegrationId(integration.id);
      } else {
        await integrationService.updateCredentials(
          createdIntegrationId,
          undefined,
          undefined,
          integrationName || `${providerDisplayName} Production`
        );
      }
      // A form that is gone must not close whichever form is open now.
      if (mounted.current) onConnected();
      else onSaved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save');
    } finally {
      setSaving(false);
    }
  };

  const handleCancel = async () => {
    // Clean up if we created an integration but user cancels
    if (createdIntegrationId && !isEditMode && !testResult?.success) {
      try {
        await integrationService.deleteIntegration(createdIntegrationId);
      } catch {
        // Best effort cleanup
      }
    }
    onCancel();
  };

  const nameRequired = isAdditionalConnection && !integrationName.trim();
  const visibleFields = fields.filter(f => isFieldVisible(provider, f, formValues));

  return (
    <div className="border border-outline-variant/20 rounded-xl bg-surface-container/60 overflow-hidden">
      <div className="p-5 space-y-3">
        {/* Setup guide */}
        <SetupGuideAccordion provider={provider} />

        {/* Connection name (new connections only) */}
        {!isEditMode && (
          <div>
            <label htmlFor={nameId} className="block text-xs font-medium text-on-surface-variant mb-1">
              Connection Name
              {isAdditionalConnection && <span className="text-error ml-0.5">*</span>}
            </label>
            <input
              id={nameId}
              type="text"
              value={integrationName}
              onChange={e => setIntegrationName(e.target.value)}
              placeholder={isAdditionalConnection
                ? `e.g. ${providerDisplayName} - Testing`
                : `e.g. ${providerDisplayName} Production`
              }
              className={`h-10 w-full px-4 bg-surface-container-high border rounded-xl text-sm text-on-surface placeholder-on-surface-variant/50 focus:outline-none focus:border-primary/40 focus:ring-2 focus:ring-primary/10 ${
                isAdditionalConnection && !integrationName.trim()
                  ? 'border-error/30'
                  : 'border-outline-variant/20'
              }`}
            />
            {isAdditionalConnection && (
              <p className="text-[11px] text-on-surface-variant/60 mt-1">
                Give this connection a distinct name (e.g. Production, Testing)
              </p>
            )}
          </div>
        )}

        {/* Form fields */}
        {visibleFields.map(field => (
          <FieldRenderer
            key={field.key}
            field={field}
            value={formValues[field.key]}
            onChange={(val) => setFormValues(v => ({ ...v, [field.key]: val }))}
            keepsSaved={isEditMode && field.isCredential}
          />
        ))}

        {/* Error display */}
        {error && (
          <div className="p-3 rounded-lg bg-error/10 border border-error/20 text-error text-xs">
            {error}
          </div>
        )}

        {/* Test result */}
        {testResult && (
          <div className={`p-3 rounded-xl border ${
            testResult.success
              ? 'bg-[#4D7C6F]/5 border-[#4D7C6F]/20'
              : 'bg-[#A63D40]/5 border-[#A63D40]/20'
          }`}>
            <div className="flex items-center gap-2">
              <Icon
                name={testResult.success ? 'check-circle' : 'alert-circle'}
                className={`w-4 h-4 ${testResult.success ? 'text-[#4D7C6F]' : 'text-[#A63D40]'}`}
              />
              <span className={`text-sm font-medium ${testResult.success ? 'text-[#4D7C6F]' : 'text-[#A63D40]'}`}>
                {testResult.code === 'TEST_NOT_SUPPORTED'
                  ? 'Connection Not Verified'
                  : testResult.success ? 'Connection Successful' : 'Connection Failed'}
              </span>
            </div>
            <p className="text-xs text-on-surface-variant ml-6 mt-1">{testResult.message}</p>
            {testResult.latency_ms > 0 && (
              <p className="text-[10px] text-on-surface-variant/50 ml-6 mt-0.5">
                Latency: {testResult.latency_ms}ms
              </p>
            )}
          </div>
        )}

        {/* Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
          <Button
            color="secondary"
            variant="tonal"
            size="sm"
            leadingIcon="zap"
            className="whitespace-nowrap"
            onClick={handleTestConnection}
            disabled={testing || saving || nameRequired}
            loading={testing}
          >
            {testing ? 'Testing...' : 'Test Connection'}
          </Button>

          <div className="ml-auto flex items-center gap-2">
            <Button
              color="surface"
              variant="text"
              size="sm"
              onClick={handleCancel}
            >
              Cancel
            </Button>

            <Button
              color="primary"
              size="sm"
              leadingIcon="check"
              className="whitespace-nowrap"
              onClick={handleSave}
              disabled={saving || testing || nameRequired}
              loading={saving}
            >
              {isEditMode ? 'Save Changes' : 'Save Connection'}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
};

// =============================================================================
// Field Renderer
// =============================================================================

const FieldRenderer: React.FC<{
  field: IntegrationFieldDef;
  value: string | number | boolean | undefined;
  onChange: (value: string | number | boolean) => void;
  /** Editing a credential: blank keeps the stored value */
  keepsSaved?: boolean;
}> = ({ field, value, onChange, keepsSaved }) => {
  const inputId = useId();
  if (field.type === 'checkbox') {
    return (
      <label className="flex items-center gap-2 cursor-pointer">
        <input
          type="checkbox"
          checked={!!value}
          onChange={e => onChange(e.target.checked)}
          className="w-4 h-4 rounded border-outline-variant accent-primary"
        />
        <span className="text-xs text-on-surface">{field.label}</span>
      </label>
    );
  }

  if (field.type === 'select') {
    return (
      <div>
        <label className="block text-xs font-medium text-on-surface-variant mb-1">{field.label}</label>
        <Select
          value={String(value || '')}
          onChange={(nextValue) => onChange(nextValue)}
          aria-label={field.label}
          className="w-full"
          options={[...(field.options?.map((opt) => ({ value: opt.value, label: opt.label })) ?? [])]}
        />
      </div>
    );
  }

  return (
    <div>
      <label htmlFor={inputId} className="block text-xs font-medium text-on-surface-variant mb-1">
        {field.label}
        {field.required && !keepsSaved && <span className="text-error ml-0.5">*</span>}
      </label>
      <input
        id={inputId}
        type={field.type}
        value={String(value ?? '')}
        placeholder={keepsSaved ? 'Leave blank to keep the saved one' : field.placeholder}
        onChange={e => onChange(field.type === 'number' ? Number(e.target.value) : e.target.value)}
        className="h-10 w-full px-4 bg-surface-container-high border border-outline-variant/20 rounded-xl text-sm text-on-surface placeholder-on-surface-variant/50 focus:outline-none focus:border-primary/40 focus:ring-2 focus:ring-primary/10"
      />
    </div>
  );
};
