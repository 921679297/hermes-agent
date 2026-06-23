import { useStore } from '@nanostores/react'
import { useEffect, useState } from 'react'

import { SegmentedControl } from '@/components/ui/segmented-control'
import {
  getHermesConfigRecord,
  getGlobalModelInfo,
  saveHermesConfig,
  setModelAssignment,
  validateProviderCredential
} from '@/hermes'
import { useI18n } from '@/i18n'
import { triggerHaptic } from '@/lib/haptics'
import { Check, Loader2, Pencil, Plus, Trash2, X } from '@/lib/icons'
import { cn } from '@/lib/utils'
import { queryClient } from '@/lib/query-client'
import { notify, notifyError } from '@/store/notifications'

import { ListRow, SectionHeading, SettingsContent } from './primitives'

/**
 * Custom model-provider configuration.
 *
 * Reads/writes the `custom_providers` list in config.yaml. Each entry becomes
 * a named provider addressable as `custom:<name>` from `model.provider` and
 * the model picker. The backend (`_normalize_custom_provider_entry` in
 * hermes_cli/config.py) already accepts {name, base_url, api_key, model,
 * api_mode}, so this UI is pure config read/write — no backend changes.
 *
 * `api_mode` selects the wire protocol. chat_completions (OpenAI-compatible)
 * is the default and the most common; codex_responses and anthropic_messages
 * cover the other two mainstream protocols the agent speaks natively.
 */

export interface CustomProvider {
  name: string
  base_url: string
  api_key: string
  model: string
  api_mode: string
}

const API_MODES = ['chat_completions', 'codex_responses', 'anthropic_messages'] as const
type ApiMode = (typeof API_MODES)[number]

const DEFAULT_FORM: CustomProvider = {
  name: '',
  base_url: '',
  api_key: '',
  model: '',
  api_mode: 'chat_completions'
}

function isCustomProvider(v: unknown): v is CustomProvider {
  return typeof v === 'object' && v !== null && typeof (v as Record<string, unknown>).name === 'string'
}

function toProviders(raw: unknown): CustomProvider[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(isCustomProvider).map(p => ({
    name: String(p.name ?? ''),
    base_url: String(p.base_url ?? ''),
    api_key: String(p.api_key ?? ''),
    model: String(p.model ?? ''),
    api_mode: String(p.api_mode ?? 'chat_completions')
  }))
}

type TestState =
  | { kind: 'idle' }
  | { kind: 'testing' }
  | { kind: 'ok'; models?: string[] }
  | { kind: 'error'; message: string }

type SaveState = 'idle' | 'saving' | 'saved'

export function CustomProviderSettings() {
  const { t } = useI18n()
  const a = t.settings.customProviders
  const [providers, setProviders] = useState<CustomProvider[]>([])
  const [loading, setLoading] = useState(true)
  const [editing, setEditing] = useState<CustomProvider | null>(null)
  const [editingIndex, setEditingIndex] = useState<number | null>(null) // null = adding new
  const [test, setTest] = useState<TestState>({ kind: 'idle' })
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const [currentProvider, setCurrentProvider] = useState<string>('')

  // Load config on mount: the custom_providers list + the active model.provider
  // (to mark which entry is currently in use).
  useEffect(() => {
    void (async () => {
      try {
        const cfg = await getHermesConfigRecord()
        setProviders(toProviders(cfg.custom_providers))
        // The active provider comes from /api/model/info (which returns the
        // structured provider field), NOT from cfg.model — GET /api/config
        // flattens the model dict to a bare string so cfg.model.provider is
        // always undefined here.
        const info = await getGlobalModelInfo()
        setCurrentProvider(typeof info.provider === 'string' ? String(info.provider) : '')
      } catch (err) {
        notifyError(err, a.loadFailed)
      } finally {
        setLoading(false)
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const persist = async (next: CustomProvider[]) => {
    setSaveState('saving')
    try {
      const cfg = await getHermesConfigRecord()
      cfg.custom_providers = next
      await saveHermesConfig(cfg)
      setProviders(next)
      // Bust the model-options cache so the chat model menu picks up the
      // added/removed/edited custom provider on its next open. Without this
      // React Query serves a stale list and a newly-configured provider (e.g.
      // a custom OpenAI-compatible endpoint) won't appear in the dropdown.
      void queryClient.invalidateQueries({ queryKey: ['model-options'] })
      setSaveState('saved')
      triggerHaptic('success')
      setTimeout(() => setSaveState('idle'), 1500)
    } catch (err) {
      setSaveState('idle')
      notifyError(err, a.saveFailed)
    }
  }

  const startAdd = () => {
    setEditing({ ...DEFAULT_FORM })
    setEditingIndex(null)
    setTest({ kind: 'idle' })
  }

  const startEdit = (p: CustomProvider, index: number) => {
    setEditing({ ...p })
    setEditingIndex(index)
    setTest({ kind: 'idle' })
  }

  const cancelEdit = () => {
    setEditing(null)
    setEditingIndex(null)
    setTest({ kind: 'idle' })
  }

  const validateForm = (p: CustomProvider): string | null => {
    if (!p.name.trim()) return a.errName
    if (!/^[a-zA-Z0-9_-]+$/.test(p.name.trim())) return a.errNameChars
    if (!p.base_url.trim()) return a.errBaseUrl
    if (!p.model.trim()) return a.errModel
    // Names must be unique (excluding the entry being edited).
    const dup = providers.findIndex((q, i) => q.name === p.name.trim() && i !== editingIndex)
    if (dup >= 0) return a.errDuplicate
    return null
  }

  const saveForm = async () => {
    if (!editing) return
    const err = validateForm(editing)
    if (err) {
      notifyError(new Error(err), err)
      return
    }
    const clean: CustomProvider = {
      name: editing.name.trim(),
      base_url: editing.base_url.trim(),
      api_key: editing.api_key.trim(),
      model: editing.model.trim(),
      api_mode: editing.api_mode
    }
    const next = [...providers]
    if (editingIndex !== null) {
      next[editingIndex] = clean
    } else {
      next.push(clean)
    }
    await persist(next)
    cancelEdit()
  }

  const remove = async (index: number) => {
    if (!window.confirm(a.confirmDelete(providers[index].name))) return
    const next = providers.filter((_, i) => i !== index)
    await persist(next)
  }

  const setAsCurrent = async (p: CustomProvider) => {
    setSaveState('saving')
    try {
      // Route through the dedicated model-assignment endpoint instead of
      // hand-building the `model` dict. The config-record `GET /api/config`
      // flattens the model dict to a bare string, so spreading `{...cfg.model}`
      // would split a string like "agnes-2.0-flash" into char-indexed keys
      // {'0':'a','1':'g',...} and corrupt config.yaml. The endpoint goes
      // through the safe backend path `_apply_main_model_assignment`.
      await setModelAssignment({
        scope: 'main',
        provider: `custom:${p.name}`,
        model: p.model,
        base_url: p.base_url,
        api_key: p.api_key
      })
      setCurrentProvider(`custom:${p.name}`)
      void queryClient.invalidateQueries({ queryKey: ['model-options'] })
      setSaveState('saved')
      notify({ kind: 'success', message: a.setModelOk(p.name) })
      setTimeout(() => setSaveState('idle'), 1500)
    } catch (err) {
      setSaveState('idle')
      notifyError(err, a.saveFailed)
    }
  }

  const testConnection = async () => {
    if (!editing?.base_url.trim()) return
    setTest({ kind: 'testing' })
    try {
      const probe = await validateProviderCredential('OPENAI_BASE_URL', editing.base_url.trim(), editing.api_key.trim())
      if (probe.reachable) {
        setTest({ kind: 'ok', models: probe.models })
        triggerHaptic('success')
      } else {
        setTest({ kind: 'error', message: probe.message || a.testFailed })
      }
    } catch (err) {
      setTest({
        kind: 'error',
        message: err instanceof Error ? err.message : a.testFailed
      })
    }
  }

  const isCurrent = (p: CustomProvider) => currentProvider === `custom:${p.name}`

  return (
    <SettingsContent>
      <div>
        <SectionHeading icon={Plus} title={a.title} />
        <p className="max-w-2xl text-[length:var(--conversation-caption-font-size)] leading-(--conversation-caption-line-height) text-(--ui-text-tertiary)">
          {a.intro}
        </p>

        <div className="mt-4 flex items-center gap-2">
          <button
            className="inline-flex items-center gap-1.5 rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-tertiary) px-3 py-1.5 text-[length:var(--conversation-caption-font-size)] font-medium transition hover:bg-(--chrome-action-hover) disabled:opacity-50"
            disabled={!!editing}
            onClick={startAdd}
            type="button"
          >
            <Plus className="size-3.5" />
            {a.add}
          </button>
          {saveState === 'saving' && (
            <span className="inline-flex items-center gap-1.5 text-[length:var(--conversation-caption-font-size)] text-(--ui-text-tertiary)">
              <Loader2 className="size-3.5 animate-spin" />
              {a.saving}
            </span>
          )}
          {saveState === 'saved' && (
            <span className="inline-flex items-center gap-1.5 text-[length:var(--conversation-caption-font-size)] text-(--ui-text-tertiary)">
              <Check className="size-3.5" />
              {a.saved}
            </span>
          )}
        </div>

        {/* Add / edit form */}
        {editing && (
          <ProviderForm
            value={editing}
            onChange={setEditing}
            test={test}
            onTest={testConnection}
            onSave={saveForm}
            onCancel={cancelEdit}
            isNew={editingIndex === null}
          />
        )}

        {/* Provider list */}
        <div className="mt-4 divide-y divide-(--ui-stroke-tertiary)">
          {loading ? (
            <div className="py-6 text-center text-[length:var(--conversation-caption-font-size)] text-(--ui-text-tertiary)">
              <Loader2 className="mx-auto size-4 animate-spin" />
            </div>
          ) : providers.length === 0 && !editing ? (
            <p className="py-6 text-center text-[length:var(--conversation-caption-font-size)] text-(--ui-text-tertiary)">
              {a.empty}
            </p>
          ) : (
            providers.map((p, i) => (
              <ListRow
                action={
                  <div className="flex items-center gap-1">
                    {!isCurrent(p) && (
                      <button
                        className="rounded-md px-2 py-1 text-[length:var(--conversation-caption-font-size)] font-medium text-(--ui-text-tertiary) transition hover:bg-(--chrome-action-hover) hover:text-(--ui-text-primary)"
                        onClick={() => void setAsCurrent(p)}
                        type="button"
                      >
                        {a.useCurrent}
                      </button>
                    )}
                    <button
                      aria-label={a.edit}
                      className="grid size-7 place-items-center rounded-md text-(--ui-text-tertiary) transition hover:bg-(--chrome-action-hover) hover:text-(--ui-text-primary)"
                      onClick={() => startEdit(p, i)}
                      type="button"
                    >
                      <Pencil className="size-3.5" />
                    </button>
                    <button
                      aria-label={a.delete}
                      className="grid size-7 place-items-center rounded-md text-(--ui-text-tertiary) transition hover:bg-(--chrome-action-hover) hover:text-(--ui-red)"
                      onClick={() => void remove(i)}
                      type="button"
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  </div>
                }
                description={`${p.base_url} · ${p.model} · ${p.api_mode}`}
                key={`${p.name}-${i}`}
                title={
                  <span className="inline-flex items-center gap-2">
                    {p.name}
                    {isCurrent(p) && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-primary/15 px-2 py-0.5 text-[length:var(--conversation-tool-font-size)] font-medium text-primary">
                        <Check className="size-3" />
                        {a.active}
                      </span>
                    )}
                  </span>
                }
              />
            ))
          )}
        </div>
      </div>
    </SettingsContent>
  )
}

interface ProviderFormProps {
  value: CustomProvider
  onChange: (v: CustomProvider) => void
  test: TestState
  onTest: () => void
  onSave: () => void
  onCancel: () => void
  isNew: boolean
}

function ProviderForm({ value, onChange, test, onTest, onSave, onCancel, isNew }: ProviderFormProps) {
  const { t } = useI18n()
  const a = t.settings.customProviders
  const [showKey, setShowKey] = useState(false)

  const field = (
    label: string,
    input: React.ReactNode,
    hint?: string
  ) => (
    <label className="flex flex-col gap-1">
      <span className="text-[length:var(--conversation-caption-font-size)] font-medium text-(--ui-text-secondary)">
        {label}
      </span>
      {input}
      {hint && (
        <span className="text-[length:var(--conversation-tool-font-size)] text-(--ui-text-tertiary)">
          {hint}
        </span>
      )}
    </label>
  )

  const inputCls =
    'rounded-lg border border-(--ui-stroke-tertiary) bg-(--ui-bg-quinary) px-3 py-1.5 text-[length:var(--conversation-caption-font-size)] outline-none placeholder:text-(--ui-text-tertiary) focus:border-(--ui-stroke-secondary)'

  return (
    <div className="mt-3 rounded-xl border border-(--ui-stroke-secondary) bg-(--ui-bg-quaternary) p-4">
      <div className="grid gap-3 sm:grid-cols-2">
        {field(
          a.fieldName,
          <input
            className={inputCls}
            disabled={!isNew}
            onChange={e => onChange({ ...value, name: e.target.value })}
            placeholder="agnes"
            spellCheck={false}
            value={value.name}
          />,
          a.hintName
        )}
        {field(
          a.fieldModel,
          <input
            className={inputCls}
            onChange={e => onChange({ ...value, model: e.target.value })}
            placeholder="agnes-2.0-flash"
            spellCheck={false}
            value={value.model}
          />
        )}
        {field(
          a.fieldBaseUrl,
          <input
            className={cn(inputCls, 'sm:col-span-2')}
            onChange={e => onChange({ ...value, base_url: e.target.value })}
            placeholder="https://api.example.com/v1"
            spellCheck={false}
            value={value.base_url}
          />
        )}
        {field(
          a.fieldApiKey,
          <div className="flex items-center gap-1.5 sm:col-span-2">
            <input
              className={cn(inputCls, 'flex-1')}
              onChange={e => onChange({ ...value, api_key: e.target.value })}
              placeholder={a.placeholderApiKey}
              spellCheck={false}
              type={showKey ? 'text' : 'password'}
              value={value.api_key}
            />
            <button
              className="shrink-0 rounded-md border border-(--ui-stroke-tertiary) px-2 py-1.5 text-[length:var(--conversation-tool-font-size)] text-(--ui-text-tertiary) transition hover:bg-(--chrome-action-hover)"
              onClick={() => setShowKey(s => !s)}
              type="button"
            >
              {showKey ? '🙈' : '👁'}
            </button>
          </div>
        )}
        {field(
          a.fieldApiMode,
          <div className="sm:col-span-2">
            <SegmentedControl
              onChange={id => onChange({ ...value, api_mode: id })}
              options={API_MODES.map(m => ({ id: m, label: a.modes[m] }))}
              value={value.api_mode}
            />
            <p className="mt-1 text-[length:var(--conversation-tool-font-size)] text-(--ui-text-tertiary)">
              {a.apiModeDesc}
            </p>
          </div>
        )}
      </div>

      {/* Test result */}
      {test.kind === 'ok' && (
        <div className="mt-3 flex items-start gap-2 rounded-lg bg-primary/10 p-2 text-[length:var(--conversation-caption-font-size)] text-primary">
          <Check className="mt-0.5 size-3.5 shrink-0" />
          <span>
            {a.testOk}
            {test.models && test.models.length > 0 && (
              <span className="text-(--ui-text-tertiary)"> · {test.models.slice(0, 5).join(', ')}{test.models.length > 5 ? '…' : ''}</span>
            )}
          </span>
        </div>
      )}
      {test.kind === 'error' && (
        <div className="mt-3 flex items-start gap-2 rounded-lg bg-(--ui-red)/10 p-2 text-[length:var(--conversation-caption-font-size)] text-(--ui-red)">
          <X className="mt-0.5 size-3.5 shrink-0" />
          <span>{test.message}</span>
        </div>
      )}

      {/* Actions */}
      <div className="mt-4 flex items-center gap-2">
        <button
          className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-[length:var(--conversation-caption-font-size)] font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50"
          disabled={!value.name.trim() || !value.base_url.trim() || !value.model.trim()}
          onClick={onSave}
          type="button"
        >
          {isNew ? a.add : a.save}
        </button>
        <button
          className="inline-flex items-center gap-1.5 rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-tertiary) px-3 py-1.5 text-[length:var(--conversation-caption-font-size)] font-medium transition hover:bg-(--chrome-action-hover) disabled:opacity-50"
          disabled={!value.base_url.trim() || test.kind === 'testing'}
          onClick={onTest}
          type="button"
        >
          {test.kind === 'testing' ? <Loader2 className="size-3.5 animate-spin" /> : <ZapIcon />}
          {test.kind === 'testing' ? a.testing : a.test}
        </button>
        <button
          className="rounded-lg px-3 py-1.5 text-[length:var(--conversation-caption-font-size)] font-medium text-(--ui-text-tertiary) transition hover:bg-(--chrome-action-hover)"
          onClick={onCancel}
          type="button"
        >
          {a.cancel}
        </button>
      </div>
    </div>
  )
}

// Inline Zap icon (avoids extra named import collision with the nav icon).
function ZapIcon() {
  return <span className="text-base leading-none">⚡</span>
}
