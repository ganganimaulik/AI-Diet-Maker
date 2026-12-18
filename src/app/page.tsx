'use client';
import { useState, useEffect, useRef } from 'react';
import { compilePromptText } from '@/lib/compile-prompt';
import { configurationNames, isDayKey, labelPlan } from '@/lib/configurations';
import { Config, DayOutput, DayProgress, GenerationJob, VerificationAttempt, VerificationIssue, DEFAULT_CONFIG, normalizeConfig, stableStringify } from '@/lib/types';
import { useConfigActions } from '@/hooks/useConfigActions';
import { useWhatsApp } from '@/hooks/useWhatsApp';
import { useDietCache } from '@/hooks/useDietCache';
import { useVerification } from '@/hooks/useVerification';
import { useAssistant } from '@/hooks/useAssistant';
import { useBuilderHistory } from '@/hooks/useBuilderHistory';
import { useIngredientLibrary } from '@/hooks/useIngredientLibrary';
import { createLibraryLookup, findUnlistedIngredients, withBuiltIns } from '@/lib/ingredient-library';
import { toBuilderSnapshot } from '@/lib/builder-history';
import { applyBuilderOperations } from '@/lib/builder-ops';
import LoginScreen from '@/components/LoginScreen';
import AppHeader from '@/components/AppHeader';
import BuilderSidebar from '@/components/planner/BuilderSidebar';
import BuilderHistoryControls from '@/components/planner/BuilderHistoryControls';
import GlobalTargetsTab from '@/components/planner/GlobalTargetsTab';
import MealEditorTab from '@/components/planner/MealEditorTab';
import DailyVariablesTab from '@/components/planner/DailyVariablesTab';
import PromptTab from '@/components/planner/PromptTab';
import IngredientLibraryTab from '@/components/planner/IngredientLibraryTab';
import GenerationControls from '@/components/planner/GenerationControls';
import OutputPanel, { OutputTab } from '@/components/planner/OutputPanel';
import LayoutModeToggle, { LayoutMode } from '@/components/planner/LayoutModeToggle';
import ApiSettingsCard, { API_SETTINGS_FIELDS } from '@/components/connections/ApiSettingsCard';
import WhatsAppConnectionCard from '@/components/connections/WhatsAppConnectionCard';
import WorkerStatusCard from '@/components/connections/WorkerStatusCard';
import SchedulerCard from '@/components/connections/SchedulerCard';
import SchedulerLogsCard from '@/components/connections/SchedulerLogsCard';
import AssistantView from '@/components/assistant/AssistantView';

const JOB_POLL_INTERVAL_MS = 3000;

const LIBRARY_NOT_LOADED_MSG = 'The ingredient library has not loaded, so a plan cannot be priced yet. Open Ingredient Library in the Diet Builder to retry.';

const isActiveJob = (job: GenerationJob) => job.status === 'queued' || job.status === 'running';

const ATTEMPT_STATUSES = ['passed', 'failed', 'error', 'skipped'] as const;

const normalizeVerificationIssue = (value: unknown): VerificationIssue | null => {
  if (!value || typeof value !== 'object') return null;
  const issue = value as Partial<VerificationIssue>;
  if (typeof issue.message !== 'string' || !issue.message) return null;
  return {
    severity: issue.severity === 'error' ? 'error' : 'warning',
    category: typeof issue.category === 'string' && issue.category ? issue.category : 'other',
    message: issue.message,
    source: issue.source === 'ai' ? 'ai' : 'math'
  };
};

const normalizeVerificationAttempt = (value: unknown): VerificationAttempt | null => {
  if (!value || typeof value !== 'object') return null;
  const attempt = value as Partial<VerificationAttempt>;
  const number = Number(attempt.attempt);
  if (!Number.isFinite(number) || number < 1) return null;
  return {
    attempt: Math.floor(number),
    status: ATTEMPT_STATUSES.includes(attempt.status as typeof ATTEMPT_STATUSES[number])
      ? attempt.status as VerificationAttempt['status']
      : 'failed',
    errorCount: Number(attempt.errorCount) || 0,
    warningCount: Number(attempt.warningCount) || 0,
    issues: Array.isArray(attempt.issues)
      ? attempt.issues.map(normalizeVerificationIssue).filter((issue): issue is VerificationIssue => !!issue)
      : [],
    aiStatus: typeof attempt.aiStatus === 'string' ? attempt.aiStatus : '',
    aiVerdict: typeof attempt.aiVerdict === 'string' ? attempt.aiVerdict : '',
    aiSummary: typeof attempt.aiSummary === 'string' ? attempt.aiSummary : '',
    error: typeof attempt.error === 'string' ? attempt.error : '',
    generatedAt: typeof attempt.generatedAt === 'string' ? attempt.generatedAt : null,
    checkedAt: typeof attempt.checkedAt === 'string' ? attempt.checkedAt : null
  };
};

const normalizeGenerationJob = (value: unknown): GenerationJob | null => {
  if (!value || typeof value !== 'object') return null;
  const job = value as Partial<GenerationJob>;
  if (
    typeof job.jobId !== 'string' ||
    typeof job.day !== 'string' ||
    !job.jobId ||
    !isDayKey(job.day) ||
    !['queued', 'running', 'completed', 'failed', 'cancelled'].includes(job.status || '')
  ) {
    return null;
  }

  return {
    jobId: job.jobId,
    day: job.day,
    status: job.status as GenerationJob['status'],
    phase: job.phase === 'verifying' ? 'verifying' : 'generating',
    responseText: typeof job.responseText === 'string' ? job.responseText : '',
    thinkingText: typeof job.thinkingText === 'string' ? job.thinkingText : '',
    error: typeof job.error === 'string' ? job.error : '',
    cacheable: job.cacheable !== false,
    isCurrentConfig: job.isCurrentConfig !== false,
    autoVerify: job.autoVerify === true,
    generationAttempt: Number(job.generationAttempt) || 0,
    maxGenerationAttempts: Math.max(1, Number(job.maxGenerationAttempts) || 1),
    verificationOk: typeof job.verificationOk === 'boolean' ? job.verificationOk : null,
    verificationAttempts: Array.isArray(job.verificationAttempts)
      ? job.verificationAttempts
        .map(normalizeVerificationAttempt)
        .filter((attempt): attempt is VerificationAttempt => !!attempt)
      : []
  };
};

/**
 * Whether two polls of the same job carry the same retry/verification state.
 * Streamed text lives in dayOutputs, so the job record only needs to re-render
 * when the run moves between attempts, phases or verdicts.
 */
const sameJobProgress = (a: GenerationJob | undefined, b: GenerationJob): boolean =>
  !!a
  && a.jobId === b.jobId
  && a.status === b.status
  && a.phase === b.phase
  && a.generationAttempt === b.generationAttempt
  && a.maxGenerationAttempts === b.maxGenerationAttempts
  && a.verificationOk === b.verificationOk
  && a.verificationAttempts.length === b.verificationAttempts.length;

export default function Home() {
  const [config, setConfig] = useState<Config>(DEFAULT_CONFIG);
  const names = configurationNames(config);
  const [savedConfig, setSavedConfig] = useState<Config | null>(null);
  const [isMounted, setIsMounted] = useState(false);
  const [currentView, setCurrentView] = useState<'planner' | 'assistant' | 'connections'>('planner');
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('builder');
  const [activeTab, setActiveTab] = useState<string>('global');
  const selectConfiguration = (day: string) => setConfig(prev => ({ ...prev, selectedGenerationDay: day }));

  // Custom prompt override state
  const [customPrompt, setCustomPrompt] = useState('');
  const [isCustomMode, setIsCustomMode] = useState(false);

  // Output and generation states.
  // Progress, streamed output and errors are all keyed by day so several days
  // can generate at the same time without overwriting each other.
  const [isBatchGenerating, setIsBatchGenerating] = useState(false);
  const [dayProgress, setDayProgress] = useState<Record<string, DayProgress>>({});
  const [dayOutputs, setDayOutputs] = useState<Record<string, DayOutput>>({});
  const [dayErrors, setDayErrors] = useState<Record<string, string>>({});
  // The durable job behind each day, kept so the UI can show which generation
  // attempt is running and what every earlier attempt was rejected for.
  const [dayJobs, setDayJobs] = useState<Record<string, GenerationJob>>({});
  const [configErrorMsg, setConfigErrorMsg] = useState('');
  const [outputTab, setOutputTab] = useState<OutputTab>('user');

  // Mirrors of state that async generation closures need to read live
  const dayProgressRef = useRef<Record<string, DayProgress>>({});
  const dayOutputsRef = useRef<Record<string, DayOutput>>({});
  const selectedDayRef = useRef('MONDAY');
  const pollingJobsRef = useRef<Record<string, { jobId: string; promise: Promise<GenerationJob>; presentOnCompletion: boolean }>>({});
  const activeJobIdsRef = useRef<Record<string, string>>({});
  const presentedJobIdsRef = useRef(new Set<string>());
  const finalizedJobIdsRef = useRef(new Set<string>());
  const batchDaysRef = useRef(new Set<string>());
  // Days the user asked to cancel. In-flight generate flows check this set at
  // every step (config save, cache check, job creation) so a cancel clicked
  // before the server job exists still prevents the run from starting.
  const cancelRequestedDaysRef = useRef(new Set<string>());
  const hasRestoredJobsRef = useRef(false);
  const isPageActiveRef = useRef(true);
  const pollingEpochRef = useRef(0);

  const markDayProgress = (day: string, status: DayProgress) => {
    dayProgressRef.current = { ...dayProgressRef.current, [day]: status };
    setDayProgress(prev => ({ ...prev, [day]: status }));
  };

  const setDayOutput = (day: string, text: string, thinking: string, isCached: boolean) => {
    dayOutputsRef.current = { ...dayOutputsRef.current, [day]: { text, thinking, isCached } };
    setDayOutputs(prev => ({ ...prev, [day]: { text, thinking, isCached } }));
  };

  const clearDayProgress = (day: string) => {
    const next = { ...dayProgressRef.current };
    delete next[day];
    dayProgressRef.current = next;
    setDayProgress(next);
  };

  const isDayBusy = (day: string) => {
    const status = dayProgressRef.current[day];
    return status === 'checking' || status === 'queued' || status === 'generating' || status === 'verifying';
  };

  // Authentication and Save states
  const [isAuthenticatedState, setIsAuthenticatedState] = useState<boolean | null>(null);
  const [passwordInput, setPasswordInput] = useState('');
  const [loginError, setLoginError] = useState('');
  const [isSavingConfig, setIsSavingConfig] = useState(false);

  // The selected generation day is stored with the config but only picks which
  // plan is on screen, so switching days is never an unsaved change by itself.
  const hasConfigChanges = (cfg: Config): boolean => !!savedConfig
    && stableStringify({ ...cfg, selectedGenerationDay: '' })
      !== stableStringify({ ...savedConfig, selectedGenerationDay: '' });
  const hasUnsavedChanges = hasConfigChanges(config);

  // Undo/redo for Diet Builder edits, kept across refreshes. A step opens the
  // tab it changed, so what came back is on screen.
  const builderHistory = useBuilderHistory(config, setConfig, ({ tab, day }) => {
    // A meal switched on or off for a day shows on the meal's tab and on that
    // day's, so undoing it from Configurations stays there.
    setActiveTab(current => (day && current === 'daily' ? 'daily' : tab));
    if (day) selectConfiguration(day);
  });

  const verification = useVerification(isAuthenticatedState);

  // A day's cached plan can change while the old one is on screen: its
  // generation finished, or going back to an earlier config restored the plan
  // that config had. Reload those days so the panel never shows one plan under
  // another plan's status, and pull in the verdicts restored with them.
  const reloadReplacedPlans = async (days: string[]) => {
    void verification.fetchVerifications();
    await Promise.all(days.map(async day => {
      const shown = dayOutputsRef.current[day];
      // Running days and hand-written-prompt output stay; a day with nothing
      // on screen loads its plan when it is picked, unless it is picked now.
      if (isDayBusy(day) || (shown ? !shown.isCached : day !== selectedDayRef.current)) return;
      const cached = await checkCache(day);
      if (!cached || isDayBusy(day)) return;
      const latest = dayOutputsRef.current[day];
      if (latest?.text === cached.responseText && latest?.thinking === cached.thinkingText) return;
      setDayOutput(day, cached.responseText, cached.thinkingText, true);
    }));
  };

  const cache = useDietCache(isAuthenticatedState, days => {
    void reloadReplacedPlans(days);
  });
  const {
    cacheStatus,
    fetchCacheStatus,
    checkCache,
    clearCache
  } = cache;

  // The per-100g nutrition rows every prompt, check and cache hash is built
  // from. Saved row by row, separately from the builder: a change takes effect
  // at once and can leave a cached plan or verdict out of date.
  const ingredientLibrary = useIngredientLibrary(() => {
    fetchCacheStatus();
    verification.fetchVerifications();
  });
  // Null until loaded. Prompts shown before then carry no nutrition rows, and
  // generation refuses to start rather than send one.
  const libraryEntries = ingredientLibrary.entries;
  const libraryLookup = libraryEntries ? createLibraryLookup(withBuiltIns(libraryEntries)) : null;
  const unlistedIngredients = libraryEntries ? findUnlistedIngredients(config, libraryEntries) : [];
  // A builder ingredient waiting to be added, carried into the library tab.
  const [libraryDraftName, setLibraryDraftName] = useState('');
  const openBuilderTab = (tab: string) => {
    setLibraryDraftName('');
    setActiveTab(tab);
  };
  const addToLibrary = (name: string) => {
    setLibraryDraftName(name.trim());
    setActiveTab('library');
  };

  // Database Save Config Function
  const saveConfig = async (configToSave = config) => {
    setIsSavingConfig(true);
    try {
      const res = await fetch('/api/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(configToSave)
      });
      if (!res.ok) {
        throw new Error('Failed to save configuration.');
      }
      setSavedConfig(configToSave);
      builderHistory.markSaved(configToSave);
      // Refresh cache status — config hash may have changed, invalidating cached responses
      fetchCacheStatus();
    } catch (e) {
      console.error('Error saving config:', e);
      alert('Failed to save configuration to database.');
      throw e;
    } finally {
      setIsSavingConfig(false);
    }
  };

  // Generation, verification and WhatsApp test sends all read the config
  // stored in the database, so unsaved edits must be saved before they run.
  // That save only ever happens with the user's go-ahead: an edit that was
  // never saved must not survive a page refresh.
  const confirmSaveChanges = () =>
    window.confirm('You have unsaved changes. Save them and continue?');

  // Asks, then saves unsaved config edits. `otherUnsavedChanges` folds a
  // caller's own unsaved state into the same prompt; the caller saves that part
  // itself. Resolves false when the user declines or the save fails.
  const ensureConfigSaved = async (otherUnsavedChanges = false): Promise<boolean> => {
    if (!hasUnsavedChanges && !otherUnsavedChanges) return true;
    if (!confirmSaveChanges()) return false;
    if (!hasUnsavedChanges) return true;
    try {
      await saveConfig(config);
      return true;
    } catch {
      return false;
    }
  };

  // A settings card saves only the fields it edits, so unsaved Diet Builder
  // edits stay unsaved until Save Configuration.
  const saveConfigFields = (fields: readonly (keyof Config)[]) => {
    if (!savedConfig) return saveConfig();
    // Skip absent fields: stableStringify tells a key holding undefined apart
    // from a missing one, so copying them would read as an unsaved change.
    const edited = Object.fromEntries(
      fields.filter(field => config[field] !== undefined).map(field => [field, config[field]])
    );
    return saveConfig({ ...savedConfig, ...edited });
  };

  const whatsapp = useWhatsApp({
    isAuthenticated: isAuthenticatedState,
    activeTab,
    currentView,
    ensureConfigSaved
  });

  const actions = useConfigActions(setConfig, setActiveTab);

  // Load config from the database into local state (shared by initial load & login)
  const loadConfig = async () => {
    const [configRes] = await Promise.all([fetch('/api/config'), ingredientLibrary.load()]);
    const configData = await configRes.json();

    if (configData.config) {
      const normalized = normalizeConfig(configData.config);
      selectedDayRef.current = normalized.selectedGenerationDay || 'MONDAY';
      setConfig(normalized);
      setSavedConfig(normalized);
      builderHistory.load(normalized);
    } else {
      // First time setup, save default config to DB
      await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(DEFAULT_CONFIG)
      });
      selectedDayRef.current = DEFAULT_CONFIG.selectedGenerationDay || 'MONDAY';
      setConfig(DEFAULT_CONFIG);
      setSavedConfig(DEFAULT_CONFIG);
      builderHistory.load(DEFAULT_CONFIG);
    }
    whatsapp.fetchWhatsAppStatus();
    whatsapp.fetchContacts();
  };

  // Check login and fetch config on mount
  useEffect(() => {
    isPageActiveRef.current = true;
    const checkAuthAndLoad = async () => {
      try {
        const authRes = await fetch('/api/auth/check');
        const authData = await authRes.json();

        if (authData.authenticated) {
          setIsAuthenticatedState(true);
          await loadConfig();
        } else {
          setIsAuthenticatedState(false);
        }
      } catch (e) {
        console.error('Error checking auth:', e);
        setIsAuthenticatedState(false);
      } finally {
        setIsMounted(true);
      }
    };

    checkAuthAndLoad();
    return () => {
      isPageActiveRef.current = false;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Login handler
  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError('');
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: passwordInput })
      });
      const data = await res.json();
      if (res.ok) {
        setIsAuthenticatedState(true);
        await loadConfig();
      } else {
        setLoginError(data.error || 'Login failed');
      }
    } catch {
      setLoginError('Network error occurred');
    }
  };

  // Logout handler
  const handleLogout = async () => {
    try {
      await fetch('/api/auth/login', { method: 'DELETE' });
      setIsAuthenticatedState(false);
      setSavedConfig(null);
      builderHistory.clear();
      hasRestoredJobsRef.current = false;
      pollingEpochRef.current += 1;
      pollingJobsRef.current = {};
      activeJobIdsRef.current = {};
      batchDaysRef.current.clear();
      cancelRequestedDaysRef.current.clear();
      dayProgressRef.current = {};
      setDayProgress({});
      setDayJobs({});
      setIsBatchGenerating(false);
    } catch (e) {
      console.error('Logout error:', e);
    }
  };

  const autoGeneratedPrompt = compilePromptText(config, {
    mode: 'single',
    selectedDay: config.selectedGenerationDay || 'MONDAY',
    library: libraryEntries ?? []
  });
  const activePrompt = isCustomMode ? customPrompt : autoGeneratedPrompt;

  // Initialize custom prompt if entering custom mode
  useEffect(() => {
    if (isCustomMode && !customPrompt) {
      setCustomPrompt(autoGeneratedPrompt);
    }
  }, [isCustomMode, autoGeneratedPrompt, customPrompt]);

  // Get the cache key for the current generation scope
  const getCurrentCacheDay = (): string => {
    return config.selectedGenerationDay || 'MONDAY';
  };

  // What the panel shows right now: the slot belonging to the selected day
  const currentDay = getCurrentCacheDay();
  const currentOutput = dayOutputs[currentDay];
  const outputText = currentOutput?.text || '';
  const thinkingText = currentOutput?.thinking || '';
  const isCachedResponse = !!currentOutput?.isCached;
  const isGenerating = dayProgress[currentDay] === 'generating';
  const isAutoVerifying = dayProgress[currentDay] === 'verifying';
  const isCacheLoading = dayProgress[currentDay] === 'checking';
  const errorMsg = dayErrors[currentDay] || configErrorMsg;

  // Keep the ref in sync so in-flight streams know which day is on screen
  useEffect(() => {
    selectedDayRef.current = currentDay;
  }, [currentDay]);

  // Clear cache for one day (or all days) and drop the matching on-screen
  // output. Days still generating keep their slot and progress.
  const handleClearCache = async (day?: string) => {
    await clearCache(day);

    setDayOutputs(prev => {
      const next = { ...prev };
      for (const d of day ? [day] : Object.keys(next)) {
        if (!isDayBusy(d)) delete next[d];
      }
      return next;
    });
    setDayErrors(prev => {
      const next = { ...prev };
      for (const d of day ? [day] : Object.keys(next)) delete next[d];
      return next;
    });

    setDayJobs(prev => {
      const next = { ...prev };
      for (const d of day ? [day] : Object.keys(next)) {
        if (!isDayBusy(d)) delete next[d];
      }
      return next;
    });

    const nextProgress: Record<string, DayProgress> = {};
    for (const [d, status] of Object.entries(dayProgressRef.current)) {
      if (isDayBusy(d) || (day && d !== day)) nextProgress[d] = status;
    }
    dayProgressRef.current = nextProgress;
    setDayProgress(nextProgress);
  };

  // Auto-load cached response when selected generation day changes.
  // A day that already holds output — loaded earlier or streaming right now —
  // keeps whatever is in its slot.
  useEffect(() => {
    if (!isMounted || isAuthenticatedState !== true) return;
    const day = config.selectedGenerationDay || 'MONDAY';
    if (dayOutputs[day] || isDayBusy(day)) return;

    let cancelled = false;
    const loadDayFromCache = async () => {
      const cached = await checkCache(day);
      if (cancelled || isDayBusy(day)) return;
      if (cached) {
        setDayOutput(day, cached.responseText, cached.thinkingText, true);
      }
    };
    loadDayFromCache();
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config.selectedGenerationDay, isMounted, isAuthenticatedState]);

  const finishBatchDay = (day: string) => {
    if (!batchDaysRef.current.delete(day)) return;
    setIsBatchGenerating(batchDaysRef.current.size > 0);
  };

  const presentGenerationJob = (job: GenerationJob) => {
    if (presentedJobIdsRef.current.has(job.jobId)) return;
    presentedJobIdsRef.current.add(job.jobId);
    selectedDayRef.current = job.day;
    setConfig(prev => prev.selectedGenerationDay === job.day
      ? prev
      : { ...prev, selectedGenerationDay: job.day });
    setCurrentView('planner');
    setLayoutMode('results');
  };

  const applyGenerationJob = (job: GenerationJob, present = false) => {
    const day = job.day;
    const previousOutput = dayOutputsRef.current[day];
    const hadText = !!previousOutput?.text;
    const hadThinking = !!previousOutput?.thinking;

    setDayJobs(prev => (sameJobProgress(prev[day], job) ? prev : { ...prev, [day]: job }));

    // In-flight progress is always shown — a running job is real regardless of
    // whether the config drifted after it was queued. isCurrentConfig only
    // decides whether a *terminal* result is trusted/cached, not whether an
    // active generation is visible.
    if (isActiveJob(job)) {
      const hasPartial = !!(job.responseText || job.thinkingText);
      if (hasPartial) {
        setDayOutputs(prev => {
          const nextOutput: DayOutput = {
            text: job.responseText,
            thinking: job.thinkingText,
            isCached: false
          };
          const existing = prev[day];
          if (existing?.text === nextOutput.text && existing?.thinking === nextOutput.thinking && !existing.isCached) {
            return prev;
          }
          const next = { ...prev, [day]: nextOutput };
          dayOutputsRef.current = next;
          return next;
        });
      }
      activeJobIdsRef.current[day] = job.jobId;
      markDayProgress(
        day,
        job.status === 'queued' ? 'queued' : job.phase === 'verifying' ? 'verifying' : 'generating'
      );
      setDayErrors(prev => prev[day] ? { ...prev, [day]: '' } : prev);
    } else {
      if (activeJobIdsRef.current[day] === job.jobId) {
        delete activeJobIdsRef.current[day];
      }

      // A cancelled job is intentional, not an error: stop the spinner and
      // drop the partial stream so the day returns to its idle state (a valid
      // cached plan reloads from the cache layer when the day is re-selected).
      if (job.status === 'cancelled') {
        clearDayProgress(day);
        setDayErrors(prev => prev[day] ? { ...prev, [day]: '' } : prev);
        setDayJobs(prev => {
          if (!prev[day]) return prev;
          const next = { ...prev };
          delete next[day];
          return next;
        });
        setDayOutputs(prev => {
          const existing = prev[day];
          if (!existing || existing.isCached) return prev;
          const next = { ...prev };
          delete next[day];
          dayOutputsRef.current = next;
          return next;
        });
        return;
      }

      // A stale finished job neither overwrites a newer cached output nor gets
      // surfaced as that day's plan — the config moved on after it was queued.
      if (!job.isCurrentConfig) {
        return;
      }

      const hasOutput = !!(job.responseText || job.thinkingText);
      if (hasOutput || job.status === 'completed') {
        setDayOutputs(prev => {
          const nextOutput: DayOutput = {
            text: job.responseText,
            thinking: job.thinkingText,
            isCached: job.status === 'completed' && job.cacheable
          };
          const existing = prev[day];
          if (
            existing?.text === nextOutput.text &&
            existing?.thinking === nextOutput.thinking &&
            existing?.isCached === nextOutput.isCached
          ) {
            return prev;
          }
          const next = { ...prev, [day]: nextOutput };
          dayOutputsRef.current = next;
          return next;
        });
      }

      if (job.status === 'completed' && job.responseText) {
        markDayProgress(day, 'done');
        setDayErrors(prev => prev[day] ? { ...prev, [day]: '' } : prev);
        if (job.cacheable && !finalizedJobIdsRef.current.has(job.jobId)) {
          finalizedJobIdsRef.current.add(job.jobId);
          void fetchCacheStatus();
          // The worker stores the verdict for the plan it kept, so pull it in
          // rather than making the user click Verify on an already-checked day.
          if (job.autoVerify) void verification.fetchVerifications();
        }
      } else {
        markDayProgress(day, 'error');
        setDayErrors(prev => ({
          ...prev,
          [day]: job.error || 'The model returned an empty response.'
        }));
      }
    }

    // Auto-select the tab only on initial transitions or explicit presentation,
    // never yank the user away from their manual tab selection during polling.
    if (selectedDayRef.current === day) {
      if (present) {
        if (job.responseText) {
          setOutputTab('user');
        } else if (job.thinkingText) {
          setOutputTab('thoughts');
        }
      } else if (!hadText && job.responseText) {
        // Plan text first became available: switch to plan view
        setOutputTab('user');
      } else if (!hadThinking && job.thinkingText && !job.responseText) {
        // Thinking first began: switch to thoughts view
        setOutputTab('thoughts');
      }
    }

    if (present) presentGenerationJob(job);
  };

  const fetchGenerationJob = async (day: string): Promise<GenerationJob | null> => {
    const res = await fetch(`/api/generate?day=${encodeURIComponent(day)}`, {
      cache: 'no-store'
    });
    const data: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const error = data && typeof data === 'object' && 'error' in data
        ? String((data as { error: unknown }).error)
        : `Unable to check generation status (${res.status}).`;
      throw new Error(error);
    }
    if (!data || typeof data !== 'object' || !('job' in data)) return null;
    return normalizeGenerationJob((data as { job: unknown }).job);
  };

  const trackGenerationJob = (
    initialJob: GenerationJob,
    presentOnCompletion = false
  ): Promise<GenerationJob> => {
    applyGenerationJob(initialJob, presentOnCompletion && !isActiveJob(initialJob));
    if (!isActiveJob(initialJob)) return Promise.resolve(initialJob);

    const existing = pollingJobsRef.current[initialJob.day];
    if (existing && existing.jobId === initialJob.jobId) {
      existing.presentOnCompletion ||= presentOnCompletion;
      return existing.promise;
    }

    const day = initialJob.day;
    const epoch = pollingEpochRef.current;
    const entry = {
      jobId: initialJob.jobId,
      promise: Promise.resolve(initialJob),
      presentOnCompletion
    };

    entry.promise = (async () => {
      let latestJob = initialJob;
      try {
        while (isActiveJob(latestJob)) {
          await new Promise(resolve => window.setTimeout(resolve, JOB_POLL_INTERVAL_MS));
          if (!isPageActiveRef.current || pollingEpochRef.current !== epoch) return latestJob;

          let polledJob: GenerationJob | null = null;
          try {
            polledJob = await fetchGenerationJob(day);
          } catch (error) {
            // A transient network failure must not turn a still-running durable
            // server job into a client-side generation failure.
            console.warn(`Unable to poll generation job for ${names[day]}; retrying.`, error);
            continue;
          }

          if (!polledJob) continue;

          // Keep tracking an active job even if the config drifted after it was
          // queued: the run still completes server-side, and whether its result
          // is surfaced is decided on completion (applyGenerationJob), not here.
          latestJob = polledJob;
          entry.jobId = polledJob.jobId;
          applyGenerationJob(
            polledJob,
            entry.presentOnCompletion && !isActiveJob(polledJob)
          );
        }
        return latestJob;
      } finally {
        if (pollingJobsRef.current[day] === entry) {
          delete pollingJobsRef.current[day];
        }
        if (!isActiveJob(latestJob)) finishBatchDay(day);
      }
    })();

    pollingJobsRef.current[day] = entry;
    return entry.promise;
  };

  // `presentJob` brings one restored job on screen (its day and the results
  // view). Only the restore after a page load does that: a later
  // reconciliation syncs job state and leaves the user on the screen they had.
  const restoreGenerationJobs = async (presentJob: boolean) => {
    try {
      const res = await fetch('/api/generate', { cache: 'no-store' });
      const data: unknown = await res.json().catch(() => null);
      if (!res.ok || !data || typeof data !== 'object') return;

      const rawJobs = 'jobs' in data && Array.isArray((data as { jobs: unknown }).jobs)
        ? (data as { jobs: unknown[] }).jobs
        : 'job' in data
          ? [(data as { job: unknown }).job]
          : [];
      // Keep every well-formed job that is still active — an in-flight
      // generation is always worth showing — but only surface a terminal job's
      // result when it was produced against the current config. A stale
      // completed/failed job is left for the cache layer to adjudicate.
      const jobs = rawJobs
        .map(normalizeGenerationJob)
        .filter((job): job is GenerationJob => !!job)
        // Cancelled jobs are deliberate and leave nothing behind — never
        // restore them as errors or outputs after a reload.
        .filter(job => job.status !== 'cancelled' && (isActiveJob(job) || job.isCurrentConfig));

      // GET returns newest jobs first. Keep one current job per day, except
      // that a job already being tracked by this tab wins over a stale list row.
      const jobsByDay = new Map<string, GenerationJob>();
      for (const job of jobs) {
        const existing = jobsByDay.get(job.day);
        const trackedId = activeJobIdsRef.current[job.day];
        if (!existing || job.jobId === trackedId) jobsByDay.set(job.day, job);
      }
      const currentJobs = [...jobsByDay.values()];
      if (currentJobs.length === 0) return;

      const activeJobs = currentJobs.filter(isActiveJob);
      if (batchDaysRef.current.size === 0 && activeJobs.length > 1) {
        activeJobs.forEach(job => batchDaysRef.current.add(job.day));
        setIsBatchGenerating(true);
      }

      const unpresentedJobs = currentJobs.filter(job => !presentedJobIdsRef.current.has(job.jobId));
      const jobToPresent = !presentJob
        ? undefined
        : unpresentedJobs.find(job => job.day === selectedDayRef.current)
          || unpresentedJobs.find(job => job.status === 'completed' && !!job.responseText)
          || unpresentedJobs.find(isActiveJob)
          || unpresentedJobs[0];

      for (const job of currentJobs) {
        applyGenerationJob(job, job === jobToPresent);
        if (isActiveJob(job)) {
          void trackGenerationJob(job, job === jobToPresent).catch(error => {
            console.error(`Error tracking restored generation for ${job.day}:`, error);
          });
        }
      }
    } catch (error) {
      console.error('Error restoring generation jobs:', error);
    }
  };

  // Restore durable jobs after the authenticated config has loaded, and do
  // another reconciliation as soon as a backgrounded tab becomes visible.
  useEffect(() => {
    if (isAuthenticatedState !== true || !savedConfig) return;
    if (!hasRestoredJobsRef.current) {
      hasRestoredJobsRef.current = true;
      void restoreGenerationJobs(true);
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') void restoreGenerationJobs(false);
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticatedState, savedConfig]);

  // Run AI Generation for one day. The target day is pinned when the request
  // starts, so a second day can be launched while this one is still running.
  // `targetDay` regenerates a day other than the selected one; `configOverride`
  // lets a caller that just changed the config generate against the new value
  // instead of the stale render closure.
  const handleGenerate = async (forceRegenerate = false, targetDay?: string, configOverride?: Config) => {
    const cfg = configOverride ?? config;
    const day = targetDay || cfg.selectedGenerationDay || 'MONDAY';
    if (isDayBusy(day)) return;

    // Unsaved edits get saved before the run, so ask before anything on screen
    // changes and stop here if the user declines.
    const isDirty = hasConfigChanges(cfg);
    if (isDirty && !confirmSaveChanges()) return;

    if (layoutMode === 'builder') {
      setLayoutMode('results');
    }

    // After the switch to the results view: that is where this message shows.
    if (!libraryEntries) {
      setConfigErrorMsg(LIBRARY_NOT_LOADED_MSG);
      return;
    }

    if (cfg.provider === 'fireworks') {
      if (!cfg.fireworksApiKey) {
        setConfigErrorMsg('Fireworks API Key is missing. Please enter your Fireworks API Key in Settings.');
        setCurrentView('connections');
        return;
      }
    } else if (cfg.provider === 'gemini-enterprise') {
      if (cfg.enterpriseAuthMethod === 'api-key' && !cfg.enterpriseApiKey) {
        setConfigErrorMsg('API Key is missing. Please enter your Agent Platform API Key in Settings.');
        setCurrentView('connections');
        return;
      }
      if (cfg.enterpriseAuthMethod === 'service-account' && !cfg.enterpriseServiceAccountJson) {
        setConfigErrorMsg('Service Account JSON is missing. Please enter your Service Account JSON in Settings.');
        setCurrentView('connections');
        return;
      }
      if (!cfg.enterpriseProjectId) {
        setConfigErrorMsg('GCP Project ID is missing. Please enter your GCP Project ID in Settings.');
        setCurrentView('connections');
        return;
      }
    } else {
      if (!cfg.apiKey) {
        setConfigErrorMsg('API Key is missing. Please enter your Gemini API Key in Settings.');
        setCurrentView('connections');
        return;
      }
    }

    // Claim the day before the first await so a double click can't start it twice
    markDayProgress(day, 'checking');
    setConfigErrorMsg('');
    setDayErrors(prev => ({ ...prev, [day]: '' }));
    // A new explicit run supersedes any earlier cancel intent for the day.
    cancelRequestedDaysRef.current.delete(day);

    // Save the edits the user agreed to so the config hash in the database
    // reflects the current state before cache validation
    if (isDirty) {
      try {
        await saveConfig(cfg);
      } catch {
        // saveConfig already shows an alert on failure; bail out
        clearDayProgress(day);
        return;
      }
    }

    // Cancelled while the config save was in flight — before any job exists.
    if (cancelRequestedDaysRef.current.has(day)) {
      clearDayProgress(day);
      return;
    }

    // The hand-written prompt belongs to the day it was authored against, so
    // regenerating any other day falls back to the compiled prompt.
    const useCustomPrompt = isCustomMode && day === (config.selectedGenerationDay || 'MONDAY');

    // Compile for the pinned day — the user may switch days while this runs
    const dayPrompt = useCustomPrompt
      ? activePrompt
      : compilePromptText(cfg, { mode: 'single', selectedDay: day, library: libraryEntries });

    // Check cache first (unless forcing regeneration)
    if (!forceRegenerate && !useCustomPrompt) {
      const cached = await checkCache(day);
      if (cached) {
        markDayProgress(day, 'done');
        setDayOutput(day, cached.responseText, cached.thinkingText, true);
        if (selectedDayRef.current === day) {
          setOutputTab('user');
        }
        return;
      }
    }

    // Cancelled while the cache check was in flight — before any job exists.
    if (cancelRequestedDaysRef.current.has(day)) {
      clearDayProgress(day);
      return;
    }

    markDayProgress(day, 'generating');
    setDayOutput(day, '', '', false);

    try {
      const selectedModel = cfg.model === 'custom' ? cfg.customModel : cfg.model;
      const res = await fetch('/api/generate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': cfg.apiKey,
          'x-fireworks-api-key': cfg.fireworksApiKey || ''
        },
        body: JSON.stringify({
          prompt: dayPrompt,
          model: selectedModel,
          thinkingLevel: cfg.thinkingLevel,
          maxTokens: cfg.maxTokens || 0,
          reasoningEffort: cfg.reasoningEffort || 'default',
          provider: cfg.provider || 'google-ai-studio',
          fireworksApiKey: cfg.fireworksApiKey,
          enterpriseAuthMethod: cfg.enterpriseAuthMethod || 'api-key',
          enterpriseApiKey: cfg.enterpriseApiKey,
          enterpriseProjectId: cfg.enterpriseProjectId,
          enterpriseLocation: cfg.enterpriseLocation || 'global',
          enterpriseServiceAccountJson: cfg.enterpriseServiceAccountJson,
          day,
          cacheable: !useCustomPrompt
        })
      });
      const data: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        const errorMessage = data && typeof data === 'object' && 'error' in data
          ? String((data as { error: unknown }).error)
          : 'Server responded with an error.';
        throw new Error(errorMessage);
      }

      const job = data && typeof data === 'object' && 'job' in data
        ? normalizeGenerationJob((data as { job: unknown }).job)
        : null;
      if (!job) throw new Error('Server did not return a valid generation job.');

      // Cancelled while the POST was in flight: cancel the freshly queued job
      // instead of starting to track it.
      if (cancelRequestedDaysRef.current.has(day)) {
        await handleCancelGeneration(day, job.jobId);
        return;
      }

      await trackGenerationJob(job, true);

    } catch (e) {
      console.error(e);
      setDayErrors(prev => ({
        ...prev,
        [day]: e instanceof Error && e.message ? e.message : 'An error occurred while connecting to the Gemini API.'
      }));
      markDayProgress(day, 'error');
      // Drop an empty slot so re-selecting the day re-checks the cache
      setDayOutputs(prev => {
        const existing = prev[day];
        if (!existing || existing.text || existing.thinking) return prev;
        const next = { ...prev };
        delete next[day];
        return next;
      });
    }
  };

  // Verification always runs against the config stored in the database, so
  // unsaved edits are saved first (once the user agrees) — otherwise the
  // checker would judge the plan against different targets than the ones on
  // screen.
  const handleVerifyDay = async (day: string) => {
    if (!(await ensureConfigSaved())) return;
    await verification.verifyDay(day);
  };

  // Only days that actually have a cached plan can be checked.
  const handleVerifyAllDays = async () => {
    if (!(await ensureConfigSaved())) return;
    const days = Object.keys(names).filter(day => cacheStatus[day]);
    if (days.length === 0) return;
    if (layoutMode === 'builder') setLayoutMode('results');
    await verification.verifyDays(days);
  };

  // Regenerate one specific day straight from the results view. The day is
  // brought on screen first so its stream is visible, and the config carrying
  // that selection is handed to handleGenerate so a confirmed save writes it too.
  const handleRegenerateDay = (day: string) => {
    if (isDayBusy(day)) return;
    const nextConfig = { ...config, selectedGenerationDay: day };
    setConfig(nextConfig);
    selectedDayRef.current = day;
    handleGenerate(true, day, nextConfig);
  };

  // Cancel one day's generation. Queued jobs are cancelled outright by the
  // server; running jobs are flagged and the worker aborts the provider stream
  // at its next cancel poll. The intent is also recorded locally so an
  // in-flight generate flow that has not created its server job yet (config
  // save / cache check / POST in flight) aborts at its next step instead of
  // enqueueing anyway.
  const handleCancelGeneration = async (day: string, jobId?: string) => {
    cancelRequestedDaysRef.current.add(day);
    try {
      // Target the exact job this client is tracking: the per-day document is
      // recycled between runs, so a stale request must not cancel a newer one.
      const targetJobId = jobId || activeJobIdsRef.current[day];
      const params = new URLSearchParams({ day });
      if (targetJobId) params.set('jobId', targetJobId);
      const res = await fetch(`/api/generate?${params.toString()}`, {
        method: 'DELETE'
      });
      const data: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        // Nothing active server-side (404) still clears stale local progress.
        if (res.status === 404) {
          clearDayProgress(day);
          finishBatchDay(day);
          return;
        }
        // 409: the tracked job was replaced by a newer run — not ours to cancel.
        if (res.status === 409) return;
        const errorMessage = data && typeof data === 'object' && 'error' in data
          ? String((data as { error: unknown }).error)
          : `Unable to cancel generation for ${names[day]}.`;
        throw new Error(errorMessage);
      }

      const job = data && typeof data === 'object' && 'job' in data
        ? normalizeGenerationJob((data as { job: unknown }).job)
        : null;
      if (job) {
        // A terminal (cancelled) job clears the day immediately; a still-
        // running job keeps the busy state until the worker aborts it and the
        // polling loop observes the cancelled status.
        applyGenerationJob(job);
        // The DELETE may only have flagged an already-running job. When no
        // tracking loop exists yet (e.g. the cancel raced the POST response),
        // start one so the terminal cancelled state actually clears the UI.
        if (isActiveJob(job) && !pollingJobsRef.current[day]) {
          void trackGenerationJob(job).catch(error => {
            console.error(`Error tracking cancelled generation for ${names[day]}:`, error);
          });
        }
      } else {
        clearDayProgress(day);
      }
      finishBatchDay(day);
    } catch (e) {
      console.error(`Error cancelling generation for ${names[day]}:`, e);
    }
  };

  // Cancel every day currently in flight (batch cancel from the controls).
  const handleCancelAllGenerations = async () => {
    const busyDays = Object.keys(names).filter(day => isDayBusy(day));
    await Promise.all(busyDays.map(day => handleCancelGeneration(day)));
  };

  // Parallel AI Generation for all configurations
  const handleGenerateAllDays = async () => {
    if (isBatchGenerating) return;

    // Same as a single day: ask before saving unsaved edits for the batch.
    if (hasUnsavedChanges && !confirmSaveChanges()) return;

    if (layoutMode === 'builder') {
      setLayoutMode('results');
    }

    // After the switch to the results view: that is where this message shows.
    if (!libraryEntries) {
      setConfigErrorMsg(LIBRARY_NOT_LOADED_MSG);
      return;
    }

    if (config.provider === 'fireworks') {
      if (!config.fireworksApiKey) {
        setConfigErrorMsg('Fireworks API Key is missing. Please enter your Fireworks API Key in Settings.');
        setCurrentView('connections');
        return;
      }
    } else if (config.provider === 'gemini-enterprise') {
      if (config.enterpriseAuthMethod === 'api-key' && !config.enterpriseApiKey) {
        setConfigErrorMsg('API Key is missing. Please enter your Agent Platform API Key in Settings.');
        setCurrentView('connections');
        return;
      }
      if (config.enterpriseAuthMethod === 'service-account' && !config.enterpriseServiceAccountJson) {
        setConfigErrorMsg('Service Account JSON is missing. Please enter your Service Account JSON in Settings.');
        setCurrentView('connections');
        return;
      }
      if (!config.enterpriseProjectId) {
        setConfigErrorMsg('GCP Project ID is missing. Please enter your GCP Project ID in Settings.');
        setCurrentView('connections');
        return;
      }
    } else {
      if (!config.apiKey) {
        setConfigErrorMsg('API Key is missing. Please enter your Gemini API Key in Settings.');
        setCurrentView('connections');
        return;
      }
    }

    if (hasUnsavedChanges) {
      try {
        await saveConfig(config);
      } catch {
        return;
      }
    }

    setIsBatchGenerating(true);
    setConfigErrorMsg('');

    // A day already generating on its own keeps running; don't duplicate it
    const daysToRun = Object.keys(names).filter(day => !isDayBusy(day));
    // Launching a batch supersedes any earlier cancel intent for these days.
    daysToRun.forEach(day => cancelRequestedDaysRef.current.delete(day));
    daysToRun.forEach(day => batchDaysRef.current.add(day));
    daysToRun.forEach(day => markDayProgress(day, 'queued'));
    setDayErrors(prev => {
      const next = { ...prev };
      daysToRun.forEach(day => { next[day] = ''; });
      return next;
    });

    const selectedModel = config.model === 'custom' ? config.customModel : config.model;

    const promises = daysToRun.map(async (day) => {
      try {
        // Check if a valid cached entry already exists for this day; if so, skip API call
        const cached = await checkCache(day);
        if (cached) {
          markDayProgress(day, 'done');
          setDayOutput(day, cached.responseText, cached.thinkingText, true);
          return;
        }

        // Cancel All clicked while the cache check was in flight — the day was
        // already marked queued locally, but no server job exists yet.
        if (cancelRequestedDaysRef.current.has(day)) {
          clearDayProgress(day);
          return;
        }

        const dayPrompt = compilePromptText(config, { mode: 'single', selectedDay: day, library: libraryEntries });
        const res = await fetch('/api/generate', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': config.apiKey,
            'x-fireworks-api-key': config.fireworksApiKey || ''
          },
          body: JSON.stringify({
            prompt: dayPrompt,
            model: selectedModel,
            thinkingLevel: config.thinkingLevel,
            maxTokens: config.maxTokens || 0,
            reasoningEffort: config.reasoningEffort || 'default',
            provider: config.provider || 'google-ai-studio',
            fireworksApiKey: config.fireworksApiKey,
            enterpriseAuthMethod: config.enterpriseAuthMethod || 'api-key',
            enterpriseApiKey: config.enterpriseApiKey,
            enterpriseProjectId: config.enterpriseProjectId,
            enterpriseLocation: config.enterpriseLocation || 'global',
            enterpriseServiceAccountJson: config.enterpriseServiceAccountJson,
            day,
            cacheable: true
          })
        });
        const data: unknown = await res.json().catch(() => null);
        if (!res.ok) {
          const errorMessage = data && typeof data === 'object' && 'error' in data
            ? String((data as { error: unknown }).error)
            : `Failed generation for ${names[day]}`;
          throw new Error(errorMessage);
        }

        const job = data && typeof data === 'object' && 'job' in data
          ? normalizeGenerationJob((data as { job: unknown }).job)
          : null;
        if (!job) throw new Error(`Server did not return a valid generation job for ${names[day]}.`);

        // Cancelled while the POST was in flight: cancel the freshly queued
        // job instead of starting to track it.
        if (cancelRequestedDaysRef.current.has(day)) {
          await handleCancelGeneration(day, job.jobId);
          return;
        }

        await trackGenerationJob(job);
      } catch (err) {
        console.error(`Error generating ${names[day]}:`, err);
        setDayErrors(prev => ({
          ...prev,
          [day]: err instanceof Error && err.message ? err.message : `Failed to generate ${names[day]}.`
        }));
        markDayProgress(day, 'error');
      } finally {
        finishBatchDay(day);
      }
    });

    await Promise.all(promises);
    batchDaysRef.current.clear();
    setIsBatchGenerating(false);
    await fetchCacheStatus();
  };

  // The assistant sees the builder as it is on screen, and a change it drafted
  // reaches the builder only once the user presses Apply on its card. It then
  // lands like any other edit: one undo step, unsaved until Save Configuration.
  const builderSnapshot = toBuilderSnapshot(config);
  const assistant = useAssistant(isAuthenticatedState, {
    selectedGenerationDay: currentDay,
    runCommand: async ({ command, day, name, value }) => {
      const target = typeof day === 'string' ? day : undefined;
      const input = typeof value === 'string' ? value : '';
      // The worker never calls these handlers. Approval dispatches the same
      // controls (including save prompts and status displays) as a manual click.
      switch (command) {
        case 'save_config': return saveConfig();
        case 'save_ingredient':
        case 'delete_ingredient': {
          if (!libraryEntries) throw new Error(LIBRARY_NOT_LOADED_MSG);
          const row = libraryEntries.find(entry => entry.name === name);
          if (command === 'delete_ingredient' && !row?.id) throw new Error('Library row no longer exists.');
          const result = command === 'delete_ingredient' && row?.id
            ? await ingredientLibrary.remove(row.id)
            : await ingredientLibrary.save(JSON.parse(input), row?.id);
          if (!result.ok) throw new Error(result.error);
          openBuilderTab('library');
          setCurrentView('planner');
          setLayoutMode('builder');
          return;
        }
        case 'edit_settings':
          setConfig(prev => ({ ...prev, ...JSON.parse(input) }));
          setCurrentView('connections');
          return;
        case 'edit_schedule': {
          const patch = JSON.parse(input);
          if ('recipientName' in patch || 'userRecipientName' in patch) {
            const contacts = await whatsapp.fetchContacts();
            if (!contacts) throw new Error('Could not load WhatsApp contacts.');
            for (const prefix of ['recipient', 'userRecipient']) {
              const recipient = patch[prefix + 'Name'];
              if (recipient === undefined) continue;
              const matches = contacts.filter(contact => contact.name === recipient);
              if (recipient && matches.length !== 1) throw new Error('Choose a unique contact in Settings.');
              const contact = recipient ? matches[0] : undefined;
              patch[prefix + 'Id'] = contact?.id || '';
              patch[prefix + 'Type'] = contact?.isGroup ? 'group' : 'contact';
            }
          }
          whatsapp.setIsSchedulerDirty(true);
          whatsapp.setSchedulerState(prev => ({ ...prev, ...patch }));
          setCurrentView('connections');
          return;
        }
        case 'open_settings':
        case 'save_schedule':
        case 'reset_whatsapp':
        case 'test_cook':
        case 'test_myself': {
          setCurrentView('connections');
          if (command === 'save_schedule') return whatsapp.saveSchedulerSettings();
          if (command === 'reset_whatsapp') return whatsapp.handleResetWhatsapp();
          if (command === 'open_settings') return;
          const cook = command === 'test_cook';
          const scheduler = whatsapp.schedulerState;
          const recipient = cook ? scheduler.recipientName : scheduler.userRecipientName;
          if (!recipient) return window.alert('Select a recipient in Settings first.');
          if (window.confirm('Send a WhatsApp test to ' + recipient + '?')) {
            return whatsapp.handleSendTestMessage(cook ? 'cook' : 'myself');
          }
          return;
        }
      }
      setCurrentView('planner');
      if (target) selectConfiguration(target);
      setLayoutMode('builder');
      switch (command) {
        case 'undo': return builderHistory.undo();
        case 'redo': return builderHistory.redo();
        case 'select_day': return openBuilderTab('daily');
        case 'open_library': return openBuilderTab('library');
        case 'open_prompt':
        case 'reset_prompt':
        case 'set_prompt':
          if (command !== 'open_prompt') {
            setCustomPrompt(input);
            setIsCustomMode(command === 'set_prompt');
          }
          return openBuilderTab('prompt');
      }
      setLayoutMode('results');
      switch (command) {
        case 'view_plan': return;
        case 'generate_day':
        case 'regenerate_day':
          if (target) return handleGenerate(command === 'regenerate_day', target, { ...config, selectedGenerationDay: target });
          return;
        case 'generate_all': return handleGenerateAllDays();
        case 'verify_day': return target ? handleVerifyDay(target) : undefined;
        case 'verify_all': return handleVerifyAllDays();
        case 'cancel_day': return target ? handleCancelGeneration(target) : undefined;
        case 'cancel_all': return handleCancelAllGenerations();
        case 'clear_day': return target ? handleClearCache(target) : undefined;
        case 'clear_all': return handleClearCache();
      }
    },
    snapshot: builderSnapshot,
    hasUnsavedChanges: !!savedConfig
      && stableStringify(builderSnapshot) !== stableStringify(toBuilderSnapshot(savedConfig)),
    apply: (operations) => setConfig(prev => {
      try {
        const { builder } = applyBuilderOperations(toBuilderSnapshot(prev), operations);
        const created = operations.find(op => op.action === 'add_configuration');
        return { ...prev, ...builder, selectedGenerationDay: typeof created?.id === 'string' ? created.id : prev.selectedGenerationDay };
      } catch {
        // Checked against the builder just before the go-ahead was recorded,
        // so only an edit landing in that same moment gets here.
        return prev;
      }
    }),
    show: ({ tab, day }) => {
      setCurrentView('planner');
      setLayoutMode('builder');
      setActiveTab(tab === 'global' || tab === 'daily' || config.meals.some(meal => meal.id === tab) ? tab : 'global');
      // The user may have undone or discarded a previously approved day.
      if (day && Object.hasOwn(names, day)) selectConfiguration(day);
    }
  });

  if (isAuthenticatedState === null || !isMounted) {
    return (
      <div className="loading-container" style={{ minHeight: '100dvh' }}>
        <div className="spinner"></div>
        <p style={{ color: 'var(--text-secondary)' }}>Checking credentials &amp; loading configuration...</p>
      </div>
    );
  }

  if (isAuthenticatedState === false) {
    return (
      <LoginScreen
        passwordInput={passwordInput}
        setPasswordInput={setPasswordInput}
        loginError={loginError}
        onSubmit={handleLogin}
      />
    );
  }

  const selectedMeal = (config.meals || []).find(m => m.id === activeTab);

  return (
    <div className="app-container">
      <AppHeader
        currentView={currentView}
        onSelectPlanner={() => {
          setCurrentView('planner');
          if (activeTab === 'whatsapp') {
            setActiveTab('global');
          }
        }}
        onSelectAssistant={() => setCurrentView('assistant')}
        onSelectConnections={() => setCurrentView('connections')}
        whatsappState={whatsapp.whatsappState}
        config={config}
        onLogout={handleLogout}
      />

      {currentView === 'planner' ? (
        <>
        <LayoutModeToggle
          layoutMode={layoutMode}
          setLayoutMode={setLayoutMode}
          hasOutput={!!outputText}
        />

        <main className={`dashboard-grid layout-${layoutMode}`}>
          {/* Left Column: Configuration Panels */}
          <section className="glass-panel" style={{ display: layoutMode === 'results' ? 'none' : 'block' }}>
            <div className="panel-header">
              <h2 className="panel-title">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.1a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/>
                  <circle cx="12" cy="12" r="3"/>
                </svg>
                Diet Builder
              </h2>
              <BuilderHistoryControls
                canUndo={builderHistory.canUndo}
                canRedo={builderHistory.canRedo}
                onUndo={builderHistory.undo}
                onRedo={builderHistory.redo}
              />
            </div>

            {hasUnsavedChanges && (
              <div className="save-config-bar">
                <span className="save-config-bar__text">
                  ⚠️ You have unsaved changes
                </span>
                <button
                  className="btn-secondary"
                  disabled={isSavingConfig}
                  onClick={() => saveConfig()}
                >
                  {isSavingConfig ? 'Saving...' : 'Save Configuration'}
                </button>
              </div>
            )}

            <div className="builder-layout">
              <BuilderSidebar
                names={names}
                meals={config.meals}
                activeTab={activeTab}
                setActiveTab={openBuilderTab}
                onAddMeal={actions.addNewMeal}
                onReorderMeals={actions.reorderMeals}
                missingLibraryCount={unlistedIngredients.length}
              />

              <div className="builder-content">
                {activeTab === 'global' && (
                  <GlobalTargetsTab config={config} actions={actions} />
                )}

                {selectedMeal && (
                  <MealEditorTab
                    names={names}
                    meal={selectedMeal}
                    canDelete={config.meals.length > 1}
                    actions={actions}
                    libraryLookup={libraryLookup}
                    onAddToLibrary={addToLibrary}
                  />
                )}

                {activeTab === 'daily' && (
                  <DailyVariablesTab
                    config={config}
                    names={names}
                    activeDay={currentDay}
                    setActiveDay={selectConfiguration}
                    actions={actions}
                    libraryLookup={libraryLookup}
                    onAddToLibrary={addToLibrary}
                  />
                )}

                {activeTab === 'library' && (
                  <IngredientLibraryTab
                    key={libraryDraftName}
                    config={config}
                    library={ingredientLibrary}
                    initialName={libraryDraftName}
                  />
                )}

                {activeTab === 'prompt' && (
                  <PromptTab
                    activePrompt={activePrompt}
                    isCustomMode={isCustomMode}
                    setIsCustomMode={setIsCustomMode}
                    setCustomPrompt={setCustomPrompt}
                  />
                )}

                <GenerationControls
                  names={names}
                  config={config}
                  setSelectedGenerationDay={selectConfiguration}
                  cacheStatus={cacheStatus}
                  currentCacheDay={getCurrentCacheDay()}
                  isGenerating={isGenerating}
                  isAutoVerifying={isAutoVerifying}
                  isBatchGenerating={isBatchGenerating}
                  dayProgress={dayProgress}
                  dayJobs={dayJobs}
                  isCacheLoading={isCacheLoading}
                  onGenerate={handleGenerate}
                  onGenerateAllDays={handleGenerateAllDays}
                  onCancel={handleCancelGeneration}
                  onCancelAll={handleCancelAllGenerations}
                  onClearCache={handleClearCache}
                  verifications={verification.verifications}
                  verifyingDays={verification.verifyingDays}
                  isVerifyingAll={verification.isVerifyingAll}
                  onVerifyDay={handleVerifyDay}
                  onVerifyAll={handleVerifyAllDays}
                />
              </div>
            </div>
          </section>

          {/* Right Column: AI Outputs */}
          <OutputPanel
            names={names}
            selectedDay={config.selectedGenerationDay || 'MONDAY'}
            onSelectDay={selectConfiguration}
            cacheStatus={cacheStatus}
            outputText={labelPlan(outputText, names[currentDay])}
            thinkingText={thinkingText}
            outputTab={outputTab}
            setOutputTab={setOutputTab}
            errorMsg={errorMsg}
            isGenerating={isGenerating}
            isBatchGenerating={isBatchGenerating}
            dayProgress={dayProgress}
            dayJobs={dayJobs}
            isCachedResponse={isCachedResponse}
            onGenerate={handleGenerate}
            onGenerateAllDays={handleGenerateAllDays}
            onRegenerateDay={handleRegenerateDay}
            onCancelDay={handleCancelGeneration}
            hidden={layoutMode === 'builder'}
            provider={config.provider}
            verifications={verification.verifications}
            verifyingDays={verification.verifyingDays}
            verifyErrors={verification.verifyErrors}
            onVerifyDay={handleVerifyDay}
          />
        </main>
        </>
      ) : currentView === 'assistant' ? (
        <AssistantView assistant={assistant} />
      ) : (
        <main className="settings-dashboard-grid animate-fadeIn">
          <ApiSettingsCard
            config={config}
            setConfig={setConfig}
            isSavingConfig={isSavingConfig}
            onSave={() => saveConfigFields(API_SETTINGS_FIELDS)}
          />

          <div className="settings-column">
            <WhatsAppConnectionCard
              whatsappState={whatsapp.whatsappState}
              isResettingWhatsapp={whatsapp.isResettingWhatsapp}
              onReset={whatsapp.handleResetWhatsapp}
            />

            <WorkerStatusCard
              workerStatus={whatsapp.workerStatus}
              workerDetails={whatsapp.workerDetails}
            />

            <SchedulerCard whatsapp={whatsapp} />

            <SchedulerLogsCard schedulerState={whatsapp.schedulerState} />
          </div>
        </main>
      )}

      <footer className="footer">
        <p>AI Diet Maker © 2026. Made with Google Gemini API.</p>
      </footer>
    </div>
  );
}
