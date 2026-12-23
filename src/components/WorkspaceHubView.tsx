import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  CheckSquare,
  Circle,
  ExternalLink,
  FileSpreadsheet,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import {
  WorkspaceAuthError,
  appendSheetRows,
  createSpreadsheet,
  createTask,
  deleteTask,
  getSheetValues,
  getSpreadsheetMetadata,
  listSpreadsheets,
  listTaskLists,
  listTasks,
  updateSheetRange,
  updateTask,
  type GoogleSheetTabMeta,
  type GoogleSpreadsheetMetadata,
  type GoogleSpreadsheetSummary,
  type GoogleTaskItem,
  type GoogleTaskList,
} from '../services/googleWorkspace';
import type { SavedPredictionRecord } from '../types/chat';

interface WorkspaceHubViewProps {
  savedPredictions: SavedPredictionRecord[];
}

interface PendingConfirmAction {
  title: string;
  description: string;
  details?: string[];
  confirmLabel: string;
  tone: 'danger' | 'primary';
  run: () => Promise<void>;
}

function isSafeGoogleUrl(raw?: string | null): raw is string {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function formatDueDate(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return d.toLocaleDateString('en-ZM', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

function GoogleSignInButton({
  onClick,
  busy,
  label = 'Sign in with Google',
}: {
  onClick: () => void;
  busy?: boolean;
  label?: string;
}) {
  return (
    <button
      type="button"
      disabled={busy}
      onClick={onClick}
      className="inline-flex min-h-[42px] items-center justify-center gap-3 rounded-full border border-[#747775] bg-white px-5 text-sm font-medium text-[#1f1f1f] transition-colors hover:bg-[#f7f8f8] active:bg-[#e8eaed] disabled:opacity-60 dark:border-slate-500 dark:bg-white dark:text-[#1f1f1f] dark:hover:bg-slate-100"
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 48 48"
        className="h-5 w-5 shrink-0"
      >
        <path
          fill="#EA4335"
          d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
        />
        <path
          fill="#4285F4"
          d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
        />
        <path
          fill="#FBBC05"
          d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
        />
        <path
          fill="#34A853"
          d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
        />
      </svg>
      <span>{busy ? 'Connecting…' : label}</span>
    </button>
  );
}

export function WorkspaceHubView({ savedPredictions }: WorkspaceHubViewProps) {
  const {
    user,
    loading: authLoading,
    authError,
    googleAccessToken,
    connectGoogleWorkspace,
    clearGoogleAccessToken,
  } = useAuth();

  const [subTab, setSubTab] = useState<'tasks' | 'sheets'>('tasks');
  const [connecting, setConnecting] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [confirmAction, setConfirmAction] = useState<PendingConfirmAction | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  // Google Tasks state
  const [taskLists, setTaskLists] = useState<GoogleTaskList[]>([]);
  const [selectedListId, setSelectedListId] = useState<string>('');
  const [tasks, setTasks] = useState<GoogleTaskItem[]>([]);
  const [showCompleted, setShowCompleted] = useState(false);
  const [tasksLoading, setTasksLoading] = useState(false);
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [newTaskDue, setNewTaskDue] = useState('');
  const [newTaskNotes, setNewTaskNotes] = useState('');
  const [editingTask, setEditingTask] = useState<{
    id: string;
    title: string;
    notes: string;
    dueDate: string;
  } | null>(null);

  // Google Sheets state
  const [spreadsheets, setSpreadsheets] = useState<GoogleSpreadsheetSummary[]>([]);
  const [sheetSearch, setSheetSearch] = useState('');
  const [sheetsLoading, setSheetsLoading] = useState(false);
  const [selectedSheetId, setSelectedSheetId] = useState<string>('');
  const [sheetMeta, setSheetMeta] = useState<GoogleSpreadsheetMetadata | null>(null);
  const [selectedTabTitle, setSelectedTabTitle] = useState<string>('');
  const [sheetValues, setSheetValues] = useState<string[][]>([]);
  const [loadedRange, setLoadedRange] = useState<string>('');
  const [valuesLoading, setValuesLoading] = useState(false);
  const [newSpreadsheetTitle, setNewSpreadsheetTitle] = useState('Apex 90 Predictions Log');
  const [newRowCsv, setNewRowCsv] = useState('');
  const [editRange, setEditRange] = useState('A1');
  const [editCellValue, setEditCellValue] = useState('');

  const handleWorkspaceError = useCallback(
    (err: unknown, fallback: string) => {
      if (err instanceof WorkspaceAuthError && (err.status === 401 || err.status === 403)) {
        clearGoogleAccessToken();
        setNotice({ tone: 'error', text: err.message });
        return;
      }
      setNotice({
        tone: 'error',
        text: err instanceof Error ? err.message : fallback,
      });
    },
    [clearGoogleAccessToken],
  );

  const handleConnect = useCallback(async () => {
    setConnecting(true);
    setNotice(null);
    try {
      const token = await connectGoogleWorkspace();
      if (!token) {
        setNotice({
          tone: 'error',
          text: 'Google sign-in completed without returning a Workspace access token. Please allow Tasks and Sheets access.',
        });
      }
    } catch {
      setNotice({
        tone: 'error',
        text: 'Sign-in was cancelled or blocked. Allow pop-ups and try again.',
      });
    } finally {
      setConnecting(false);
    }
  }, [connectGoogleWorkspace]);

  // Load task lists when connected
  const fetchTaskLists = useCallback(async () => {
    if (!googleAccessToken) return;
    setTasksLoading(true);
    try {
      const lists = await listTaskLists(googleAccessToken);
      setTaskLists(lists);
      setSelectedListId((prev) =>
        prev && lists.some((l) => l.id === prev) ? prev : lists[0]?.id || '',
      );
    } catch (err) {
      handleWorkspaceError(err, 'Unable to load Google Task lists.');
    } finally {
      setTasksLoading(false);
    }
  }, [googleAccessToken, handleWorkspaceError]);

  const fetchTasksForList = useCallback(
    async (listId: string, includeCompleted: boolean) => {
      if (!googleAccessToken || !listId) {
        setTasks([]);
        return;
      }
      setTasksLoading(true);
      try {
        const items = await listTasks(googleAccessToken, listId, {
          showCompleted: includeCompleted,
        });
        setTasks(items);
      } catch (err) {
        handleWorkspaceError(err, 'Unable to load tasks.');
      } finally {
        setTasksLoading(false);
      }
    },
    [googleAccessToken, handleWorkspaceError],
  );

  // Load spreadsheets when connected
  const fetchSpreadsheets = useCallback(
    async (query = '') => {
      if (!googleAccessToken) return;
      setSheetsLoading(true);
      try {
        const files = await listSpreadsheets(googleAccessToken, query);
        setSpreadsheets(files);
      } catch (err) {
        handleWorkspaceError(err, 'Unable to load Google Sheets from Drive.');
      } finally {
        setSheetsLoading(false);
      }
    },
    [googleAccessToken, handleWorkspaceError],
  );

  const loadSpreadsheetAndFirstTab = useCallback(
    async (spreadsheetId: string) => {
      if (!googleAccessToken || !spreadsheetId) return;
      setSelectedSheetId(spreadsheetId);
      setValuesLoading(true);
      setSheetMeta(null);
      setSheetValues([]);
      setSelectedTabTitle('');
      try {
        const meta = await getSpreadsheetMetadata(googleAccessToken, spreadsheetId);
        setSheetMeta(meta);
        const firstTab = meta.sheets[0]?.title || '';
        setSelectedTabTitle(firstTab);
        if (firstTab) {
          const valRes = await getSheetValues(googleAccessToken, spreadsheetId, firstTab);
          setSheetValues(valRes.values);
          setLoadedRange(valRes.range);
        }
      } catch (err) {
        handleWorkspaceError(err, 'Unable to read spreadsheet metadata or values.');
      } finally {
        setValuesLoading(false);
      }
    },
    [googleAccessToken, handleWorkspaceError],
  );

  const loadTabValues = useCallback(
    async (spreadsheetId: string, tabTitle: string) => {
      if (!googleAccessToken || !spreadsheetId || !tabTitle) return;
      setSelectedTabTitle(tabTitle);
      setValuesLoading(true);
      try {
        const valRes = await getSheetValues(googleAccessToken, spreadsheetId, tabTitle);
        setSheetValues(valRes.values);
        setLoadedRange(valRes.range);
      } catch (err) {
        handleWorkspaceError(err, `Unable to read tab "${tabTitle}".`);
      } finally {
        setValuesLoading(false);
      }
    },
    [googleAccessToken, handleWorkspaceError],
  );

  useEffect(() => {
    if (!googleAccessToken) {
      setTaskLists([]);
      setTasks([]);
      setSpreadsheets([]);
      setSheetMeta(null);
      setSheetValues([]);
      return;
    }
    void fetchTaskLists();
    void fetchSpreadsheets('');
  }, [fetchSpreadsheets, fetchTaskLists, googleAccessToken]);

  useEffect(() => {
    if (googleAccessToken && selectedListId) {
      void fetchTasksForList(selectedListId, showCompleted);
    }
  }, [fetchTasksForList, googleAccessToken, selectedListId, showCompleted]);

  const executeConfirmedAction = useCallback(async () => {
    if (!confirmAction) return;
    setConfirmBusy(true);
    setNotice(null);
    try {
      await confirmAction.run();
      setConfirmAction(null);
    } catch (err) {
      handleWorkspaceError(err, 'Operation failed.');
      setConfirmAction(null);
    } finally {
      setConfirmBusy(false);
    }
  }, [confirmAction, handleWorkspaceError]);

  const activeTaskList = useMemo(
    () => taskLists.find((l) => l.id === selectedListId) || null,
    [selectedListId, taskLists],
  );

  const activeTabMeta: GoogleSheetTabMeta | null = useMemo(
    () => sheetMeta?.sheets.find((s) => s.title === selectedTabTitle) || null,
    [selectedTabTitle, sheetMeta],
  );

  // Task handlers
  const handleCreateTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!googleAccessToken || !selectedListId || !newTaskTitle.trim()) return;
    setNotice(null);
    try {
      const created = await createTask(googleAccessToken, selectedListId, {
        title: newTaskTitle,
        notes: newTaskNotes,
        dueDate: newTaskDue,
      });
      setNewTaskTitle('');
      setNewTaskDue('');
      setNewTaskNotes('');
      setNotice({ tone: 'ok', text: `Task "${created.title}" added to ${activeTaskList?.title || 'Google Tasks'}.` });
      await fetchTasksForList(selectedListId, showCompleted);
    } catch (err) {
      handleWorkspaceError(err, 'Unable to create task.');
    }
  };

  const requestToggleTask = (task: GoogleTaskItem) => {
    if (!googleAccessToken || !selectedListId) return;
    const nextStatus = task.status === 'completed' ? 'needsAction' : 'completed';
    setConfirmAction({
      title: nextStatus === 'completed' ? 'Mark task complete?' : 'Reopen completed task?',
      description: `Update "${task.title}" in ${activeTaskList?.title || 'Google Tasks'} to ${nextStatus === 'completed' ? 'Completed' : 'Needs Action'}.`,
      confirmLabel: nextStatus === 'completed' ? 'Mark Complete' : 'Reopen Task',
      tone: 'primary',
      run: async () => {
        await updateTask(googleAccessToken, selectedListId, task.id, { status: nextStatus });
        setNotice({ tone: 'ok', text: `Updated "${task.title}".` });
        await fetchTasksForList(selectedListId, showCompleted);
      },
    });
  };

  const requestSaveEditedTask = (e: React.FormEvent) => {
    e.preventDefault();
    if (!googleAccessToken || !selectedListId || !editingTask || !editingTask.title.trim()) return;
    const snapshot = { ...editingTask };
    setConfirmAction({
      title: 'Update Google Task?',
      description: `Save changes to "${snapshot.title}" in ${activeTaskList?.title || 'Google Tasks'}.`,
      confirmLabel: 'Save Changes',
      tone: 'primary',
      run: async () => {
        await updateTask(googleAccessToken, selectedListId, snapshot.id, {
          title: snapshot.title,
          notes: snapshot.notes,
          due: snapshot.dueDate ? `${snapshot.dueDate}T00:00:00.000Z` : undefined,
        });
        setEditingTask(null);
        setNotice({ tone: 'ok', text: `Saved updates to "${snapshot.title}".` });
        await fetchTasksForList(selectedListId, showCompleted);
      },
    });
  };

  const requestDeleteTask = (task: GoogleTaskItem) => {
    if (!googleAccessToken || !selectedListId) return;
    setConfirmAction({
      title: 'Delete Google Task?',
      description: `Permanently delete "${task.title}" from ${activeTaskList?.title || 'Google Tasks'}? This cannot be undone.`,
      confirmLabel: 'Delete Task',
      tone: 'danger',
      run: async () => {
        await deleteTask(googleAccessToken, selectedListId, task.id);
        setNotice({ tone: 'ok', text: `Deleted "${task.title}".` });
        await fetchTasksForList(selectedListId, showCompleted);
      },
    });
  };

  const handleAddPredictionReviewTask = async (pred: SavedPredictionRecord) => {
    if (!googleAccessToken || !selectedListId) return;
    try {
      const title = `Review ${pred.matchTitle}: ${pred.bestPick}`;
      const notes = `${pred.competition} · Confidence: ${pred.confidence} · Risk: ${pred.riskLevel}`;
      await createTask(googleAccessToken, selectedListId, { title, notes });
      setNotice({ tone: 'ok', text: `Created review task for ${pred.matchTitle}.` });
      await fetchTasksForList(selectedListId, showCompleted);
    } catch (err) {
      handleWorkspaceError(err, 'Unable to create review task.');
    }
  };

  // Sheets handlers
  const handleCreateSpreadsheet = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!googleAccessToken || !newSpreadsheetTitle.trim()) return;
    setNotice(null);
    try {
      const meta = await createSpreadsheet(
        googleAccessToken,
        newSpreadsheetTitle.trim(),
        'Predictions',
        ['Saved At', 'Match', 'Competition', 'Best Pick', 'Confidence', 'Risk Level'],
      );
      setNotice({ tone: 'ok', text: `Created spreadsheet "${meta.title}".` });
      await fetchSpreadsheets(sheetSearch);
      await loadSpreadsheetAndFirstTab(meta.spreadsheetId);
    } catch (err) {
      handleWorkspaceError(err, 'Unable to create spreadsheet.');
    }
  };

  const requestAppendCustomRow = (e: React.FormEvent) => {
    e.preventDefault();
    if (!googleAccessToken || !sheetMeta || !selectedTabTitle || !newRowCsv.trim()) return;
    const cells = newRowCsv.split(',').map((c) => c.trim());
    setConfirmAction({
      title: 'Append row to Google Sheet?',
      description: `Add 1 new row to tab "${selectedTabTitle}" inside "${sheetMeta.title}".`,
      details: [cells.join(' | ')],
      confirmLabel: 'Append Row',
      tone: 'primary',
      run: async () => {
        await appendSheetRows(googleAccessToken, sheetMeta.spreadsheetId, selectedTabTitle, [cells]);
        setNewRowCsv('');
        setNotice({ tone: 'ok', text: `Appended 1 row to "${selectedTabTitle}".` });
        await loadTabValues(sheetMeta.spreadsheetId, selectedTabTitle);
      },
    });
  };

  const requestUpdateCellRange = (e: React.FormEvent) => {
    e.preventDefault();
    if (!googleAccessToken || !sheetMeta || !selectedTabTitle || !editRange.trim()) return;
    const rowValues = editCellValue.split(',').map((c) => c.trim());
    setConfirmAction({
      title: 'Overwrite spreadsheet cells?',
      description: `Overwrite range ${selectedTabTitle}!${editRange.trim()} inside "${sheetMeta.title}"? Existing cell data in this range will be replaced.`,
      details: [`New values: ${rowValues.join(' | ')}`],
      confirmLabel: 'Overwrite Range',
      tone: 'danger',
      run: async () => {
        const res = await updateSheetRange(
          googleAccessToken,
          sheetMeta.spreadsheetId,
          selectedTabTitle,
          editRange.trim(),
          [rowValues],
        );
        setNotice({
          tone: 'ok',
          text: `Updated ${res.updatedCells} cell(s) in ${res.updatedRange}.`,
        });
        await loadTabValues(sheetMeta.spreadsheetId, selectedTabTitle);
      },
    });
  };

  const requestExportPredictions = () => {
    if (!googleAccessToken || !sheetMeta || !selectedTabTitle || savedPredictions.length === 0) return;
    const rows = savedPredictions.map((p) => [
      p.createdAt || '',
      p.matchTitle,
      p.competition,
      p.bestPick,
      p.confidence,
      p.riskLevel,
    ]);
    setConfirmAction({
      title: `Export ${rows.length} prediction(s) to Google Sheets?`,
      description: `Append ${rows.length} saved Apex 90 prediction row(s) to tab "${selectedTabTitle}" in "${sheetMeta.title}".`,
      details: rows.slice(0, 5).map((r) => `${r[1]} — ${r[3]} (${r[4]})`),
      confirmLabel: `Export ${rows.length} Row(s)`,
      tone: 'primary',
      run: async () => {
        const res = await appendSheetRows(
          googleAccessToken,
          sheetMeta.spreadsheetId,
          selectedTabTitle,
          rows,
        );
        setNotice({
          tone: 'ok',
          text: `Exported ${res.updatedRows} prediction row(s) to "${selectedTabTitle}".`,
        });
        await loadTabValues(sheetMeta.spreadsheetId, selectedTabTitle);
      },
    });
  };

  if (authLoading) {
    return (
      <div className="flex-1 px-4 py-10 sm:px-6">
        <div className="mx-auto max-w-2xl rounded-xl border border-slate-200 bg-white/80 p-8 text-center text-sm text-slate-500 dark:border-slate-800 dark:bg-slate-900/70 dark:text-slate-400">
          Checking Google Workspace connection…
        </div>
      </div>
    );
  }

  // Signed-out or missing in-memory OAuth access token connect screen (zero fake data)
  if (!user || !googleAccessToken) {
    return (
      <div className="flex-1 px-4 py-8 sm:px-6 sm:py-12">
        <div className="mx-auto max-w-xl rounded-2xl border border-slate-200 bg-white/95 p-6 text-center shadow-xs sm:p-8 dark:border-slate-800 dark:bg-slate-900/90 space-y-5">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl border border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-400">
            <FileSpreadsheet className="h-6 w-6" aria-hidden="true" />
          </div>
          <div className="space-y-2">
            <h1 className="font-display text-xl font-bold tracking-tight text-slate-950 dark:text-white sm:text-2xl">
              Connect Google Tasks &amp; Google Sheets
            </h1>
            <p className="text-sm leading-relaxed text-slate-600 dark:text-slate-300">
              Sign in with Google to manage live match-review checklists in{' '}
              <span className="font-semibold text-slate-900 dark:text-white">Google Tasks</span> and
              browse, edit, or export your Apex 90 predictions to real{' '}
              <span className="font-semibold text-slate-900 dark:text-white">Google Sheets</span>.
            </p>
          </div>

          {(notice?.text || authError) && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
              {notice?.text || authError}
            </div>
          )}

          <div className="flex flex-col items-center gap-2 pt-1">
            <GoogleSignInButton
              onClick={() => void handleConnect()}
              busy={connecting}
              label={user ? 'Reconnect Google Tasks & Sheets' : 'Sign in with Google'}
            />
            <span className="text-[11px] text-slate-500 dark:text-slate-400">
              {user
                ? `Signed in as ${user.email || 'Google user'} · Reconnect once per session to authorize live Tasks & Sheets access.`
                : 'Your access token stays in memory only and clears automatically when you sign out.'}
            </span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 px-4 py-5 sm:px-6 sm:py-6">
      <div className="mx-auto w-full max-w-5xl space-y-5">
        {/* Header & Sub-Tab Switcher */}
        <section className="rounded-xl border border-slate-200 bg-white/95 p-4 sm:p-5 dark:border-slate-800 dark:bg-slate-900/85">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                {subTab === 'tasks' ? (
                  <CheckSquare className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                ) : (
                  <FileSpreadsheet className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                )}
                <h1 className="font-display text-lg font-bold tracking-tight text-slate-950 dark:text-white sm:text-xl">
                  Google Workspace
                </h1>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Connected as <span className="font-medium text-slate-700 dark:text-slate-200">{user.email}</span> · Live Google Tasks &amp; Sheets
              </p>
            </div>

            <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 dark:border-slate-700 dark:bg-slate-800">
              <button
                type="button"
                onClick={() => setSubTab('tasks')}
                className={`inline-flex min-h-[36px] items-center gap-1.5 rounded-md px-3.5 text-xs font-semibold transition-colors ${
                  subTab === 'tasks'
                    ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-950 dark:text-white'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                }`}
              >
                <CheckSquare className="h-3.5 w-3.5" aria-hidden="true" />
                Google Tasks
              </button>
              <button
                type="button"
                onClick={() => setSubTab('sheets')}
                className={`inline-flex min-h-[36px] items-center gap-1.5 rounded-md px-3.5 text-xs font-semibold transition-colors ${
                  subTab === 'sheets'
                    ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-950 dark:text-white'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                }`}
              >
                <FileSpreadsheet className="h-3.5 w-3.5" aria-hidden="true" />
                Google Sheets
              </button>
            </div>
          </div>

          {notice && (
            <div
              className={`mt-3 flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${
                notice.tone === 'ok'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200'
                  : 'border-rose-200 bg-rose-50 text-rose-900 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200'
              }`}
            >
              <span>{notice.text}</span>
              <button
                type="button"
                onClick={() => setNotice(null)}
                aria-label="Dismiss notification"
                className="shrink-0 opacity-70 hover:opacity-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </section>

        {/* ----------------------------- GOOGLE TASKS ----------------------------- */}
        {subTab === 'tasks' && (
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1fr_320px]">
            <section className="rounded-xl border border-slate-200 bg-white/95 p-4 sm:p-5 space-y-4 dark:border-slate-800 dark:bg-slate-900/85">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label="Select Google Task list"
                    value={selectedListId}
                    onChange={(e) => setSelectedListId(e.target.value)}
                    className="h-9 rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs font-semibold text-slate-900 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                  >
                    {taskLists.length === 0 ? (
                      <option value="">No task lists found</option>
                    ) : (
                      taskLists.map((list) => (
                        <option key={list.id} value={list.id}>
                          {list.title}
                        </option>
                      ))
                    )}
                  </select>
                  <button
                    type="button"
                    onClick={() => setShowCompleted((prev) => !prev)}
                    className="h-9 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                  >
                    {showCompleted ? 'Showing All' : 'Open Only'}
                  </button>
                </div>

                <button
                  type="button"
                  disabled={tasksLoading}
                  onClick={() => {
                    void fetchTaskLists();
                    if (selectedListId) void fetchTasksForList(selectedListId, showCompleted);
                  }}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${tasksLoading ? 'animate-spin' : ''}`} />
                  Refresh
                </button>
              </div>

              {/* Create Task Form */}
              <form onSubmit={(e) => void handleCreateTask(e)} className="grid grid-cols-1 gap-2 rounded-lg border border-slate-200 bg-slate-50/70 p-3 sm:grid-cols-[1fr_140px_auto] dark:border-slate-700/80 dark:bg-slate-900/50">
                <input
                  type="text"
                  value={newTaskTitle}
                  onChange={(e) => setNewTaskTitle(e.target.value)}
                  placeholder="New task title (e.g., Check Arsenal starting XI)"
                  className="h-9 rounded-md border border-slate-200 bg-white px-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
                <input
                  type="date"
                  value={newTaskDue}
                  onChange={(e) => setNewTaskDue(e.target.value)}
                  aria-label="Due date"
                  className="h-9 rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
                <button
                  type="submit"
                  disabled={!selectedListId || !newTaskTitle.trim()}
                  className="inline-flex h-9 items-center justify-center gap-1.5 rounded-md bg-emerald-600 px-3.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add
                </button>
                <input
                  type="text"
                  value={newTaskNotes}
                  onChange={(e) => setNewTaskNotes(e.target.value)}
                  placeholder="Optional notes (odds, market, kickoff CAT)"
                  className="h-8 rounded-md border border-slate-200 bg-white px-3 text-xs text-slate-800 placeholder:text-slate-400 focus:border-emerald-600 focus:outline-none sm:col-span-3 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                />
              </form>

              {/* Edit Task Inline Form */}
              {editingTask && (
                <form
                  onSubmit={requestSaveEditedTask}
                  className="space-y-2 rounded-lg border border-blue-200 bg-blue-50/60 p-3 dark:border-blue-800 dark:bg-blue-950/30"
                >
                  <div className="text-[11px] font-semibold text-blue-900 dark:text-blue-200">
                    Edit Task
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_140px]">
                    <input
                      type="text"
                      value={editingTask.title}
                      onChange={(e) => setEditingTask({ ...editingTask, title: e.target.value })}
                      className="h-9 rounded-md border border-blue-200 bg-white px-3 text-xs text-slate-900 dark:border-blue-700 dark:bg-slate-900 dark:text-white"
                    />
                    <input
                      type="date"
                      value={editingTask.dueDate}
                      onChange={(e) => setEditingTask({ ...editingTask, dueDate: e.target.value })}
                      className="h-9 rounded-md border border-blue-200 bg-white px-2.5 text-xs text-slate-900 dark:border-blue-700 dark:bg-slate-900 dark:text-white"
                    />
                  </div>
                  <textarea
                    value={editingTask.notes}
                    onChange={(e) => setEditingTask({ ...editingTask, notes: e.target.value })}
                    rows={2}
                    placeholder="Notes"
                    className="w-full rounded-md border border-blue-200 bg-white px-3 py-2 text-xs text-slate-900 dark:border-blue-700 dark:bg-slate-900 dark:text-white"
                  />
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setEditingTask(null)}
                      className="h-8 rounded-md border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      className="h-8 rounded-md bg-blue-600 px-3 text-xs font-semibold text-white hover:bg-blue-700"
                    >
                      Review &amp; Save
                    </button>
                  </div>
                </form>
              )}

              {/* Task Rows */}
              {tasksLoading && tasks.length === 0 ? (
                <div className="space-y-2" aria-busy="true">
                  {[0, 1, 2].map((i) => (
                    <div key={i} className="h-14 animate-pulse rounded-lg bg-slate-100 dark:bg-slate-800/70" />
                  ))}
                </div>
              ) : tasks.length === 0 ? (
                <div className="rounded-lg border border-dashed border-slate-300 px-4 py-8 text-center text-xs text-slate-500 dark:border-slate-700 dark:text-slate-400">
                  No tasks found in {activeTaskList?.title || 'this list'}. Add one above to get started.
                </div>
              ) : (
                <div className="divide-y divide-slate-100 rounded-lg border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                  {tasks.map((task) => {
                    const isDone = task.status === 'completed';
                    return (
                      <div key={task.id} className="flex items-start justify-between gap-3 px-3.5 py-3">
                        <button
                          type="button"
                          onClick={() => requestToggleTask(task)}
                          className="mt-0.5 shrink-0 text-slate-400 hover:text-emerald-600 dark:hover:text-emerald-400"
                          aria-label={isDone ? `Mark "${task.title}" incomplete` : `Mark "${task.title}" complete`}
                        >
                          {isDone ? (
                            <CheckCircle2 className="h-4.5 w-4.5 text-emerald-600 dark:text-emerald-400" />
                          ) : (
                            <Circle className="h-4.5 w-4.5" />
                          )}
                        </button>
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div
                            className={`text-sm font-medium ${
                              isDone
                                ? 'line-through text-slate-400 dark:text-slate-500'
                                : 'text-slate-900 dark:text-white'
                            }`}
                          >
                            {task.title}
                          </div>
                          {task.notes && (
                            <p className="text-xs text-slate-500 dark:text-slate-400 whitespace-pre-line">
                              {task.notes}
                            </p>
                          )}
                          {task.due && (
                            <div className="font-mono text-[10px] text-slate-500 tabular-nums dark:text-slate-400">
                              Due: {formatDueDate(task.due)}
                            </div>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() =>
                              setEditingTask({
                                id: task.id,
                                title: task.title,
                                notes: task.notes || '',
                                dueDate: task.due ? task.due.slice(0, 10) : '',
                              })
                            }
                            aria-label={`Edit "${task.title}"`}
                            className="rounded-md p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => requestDeleteTask(task)}
                            aria-label={`Delete "${task.title}"`}
                            className="rounded-md p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/40 dark:hover:text-rose-400"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Quick Add from Saved Predictions */}
            <aside className="rounded-xl border border-slate-200 bg-white/95 p-4 space-y-3 h-fit dark:border-slate-800 dark:bg-slate-900/85">
              <div className="text-xs font-semibold text-slate-900 dark:text-white">
                Saved Picks → Tasks
              </div>
              {savedPredictions.length === 0 ? (
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Save a prediction from the Predict view to turn it into a quick Google Task review item here.
                </p>
              ) : (
                <div className="space-y-2">
                  {savedPredictions.slice(0, 6).map((pred) => (
                    <div
                      key={pred.id}
                      className="rounded-lg border border-slate-200 bg-slate-50/70 p-2.5 text-xs space-y-1.5 dark:border-slate-700/80 dark:bg-slate-800/50"
                    >
                      <div className="font-semibold text-slate-900 dark:text-white truncate">
                        {pred.matchTitle}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                        {pred.bestPick} · {pred.confidence}
                      </div>
                      <button
                        type="button"
                        disabled={!selectedListId}
                        onClick={() => void handleAddPredictionReviewTask(pred)}
                        className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 hover:underline disabled:opacity-50 dark:text-emerald-400"
                      >
                        <Plus className="h-3 w-3" />
                        Add Review Task
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </aside>
          </div>
        )}

        {/* ----------------------------- GOOGLE SHEETS ---------------------------- */}
        {subTab === 'sheets' && (
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-[300px_1fr]">
            {/* Spreadsheet Picker & Create */}
            <aside className="rounded-xl border border-slate-200 bg-white/95 p-4 space-y-4 h-fit dark:border-slate-800 dark:bg-slate-900/85">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void fetchSpreadsheets(sheetSearch);
                }}
                className="flex gap-1.5"
              >
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    value={sheetSearch}
                    onChange={(e) => setSheetSearch(e.target.value)}
                    placeholder="Search Drive sheets..."
                    className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50 pl-8 pr-2 text-xs text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                  />
                </div>
                <button
                  type="submit"
                  className="h-9 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                >
                  Find
                </button>
              </form>

              <form onSubmit={(e) => void handleCreateSpreadsheet(e)} className="space-y-2 border-y border-slate-100 py-3 dark:border-slate-800">
                <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                  New Predictions Spreadsheet
                </label>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={newSpreadsheetTitle}
                    onChange={(e) => setNewSpreadsheetTitle(e.target.value)}
                    className="h-8 flex-1 rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                  />
                  <button
                    type="submit"
                    disabled={!newSpreadsheetTitle.trim()}
                    className="inline-flex h-8 items-center gap-1 rounded-md bg-emerald-600 px-2.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                  >
                    <Plus className="h-3 w-3" />
                    New
                  </button>
                </div>
              </form>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                  <span className="font-semibold">Your Spreadsheets</span>
                  <button
                    type="button"
                    onClick={() => void fetchSpreadsheets(sheetSearch)}
                    className="hover:text-slate-900 dark:hover:text-white"
                    aria-label="Refresh spreadsheets list"
                  >
                    <RefreshCw className={`h-3 w-3 ${sheetsLoading ? 'animate-spin' : ''}`} />
                  </button>
                </div>

                {sheetsLoading && spreadsheets.length === 0 ? (
                  <div className="space-y-1.5">
                    {[0, 1, 2].map((i) => (
                      <div key={i} className="h-10 animate-pulse rounded-lg bg-slate-100 dark:bg-slate-800/70" />
                    ))}
                  </div>
                ) : spreadsheets.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-slate-300 px-3 py-5 text-center text-xs text-slate-500 dark:border-slate-700 dark:text-slate-400">
                    No spreadsheets found. Create one above to get started.
                  </p>
                ) : (
                  <div className="max-h-72 space-y-1 overflow-y-auto pr-0.5">
                    {spreadsheets.map((file) => {
                      const active = file.id === selectedSheetId;
                      return (
                        <button
                          key={file.id}
                          type="button"
                          onClick={() => void loadSpreadsheetAndFirstTab(file.id)}
                          className={`w-full rounded-lg border px-3 py-2 text-left text-xs transition-colors ${
                            active
                              ? 'border-emerald-600 bg-emerald-50/80 text-emerald-950 dark:border-emerald-500 dark:bg-emerald-950/40 dark:text-emerald-100'
                              : 'border-transparent hover:border-slate-200 hover:bg-slate-50 text-slate-800 dark:text-slate-200 dark:hover:border-slate-700 dark:hover:bg-slate-800/60'
                          }`}
                        >
                          <div className="truncate font-semibold">{file.name}</div>
                          {file.modifiedTime && (
                            <div className="font-mono text-[10px] text-slate-500 tabular-nums dark:text-slate-400">
                              {formatDueDate(file.modifiedTime)}
                            </div>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </aside>

            {/* Active Spreadsheet Viewer & Editor */}
            <section className="rounded-xl border border-slate-200 bg-white/95 p-4 sm:p-5 space-y-4 min-w-0 dark:border-slate-800 dark:bg-slate-900/85">
              {!sheetMeta ? (
                <div className="rounded-lg border border-dashed border-slate-300 px-4 py-12 text-center text-xs text-slate-500 dark:border-slate-700 dark:text-slate-400">
                  {valuesLoading
                    ? 'Loading spreadsheet tabs and values…'
                    : 'Select a Google Sheet on the left—or create a new one—to view tabs, edit cells, or export saved Apex 90 predictions.'}
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <h2 className="truncate font-display text-base font-bold text-slate-950 dark:text-white">
                        {sheetMeta.title}
                      </h2>
                      <div className="font-mono text-[10px] text-slate-500 tabular-nums dark:text-slate-400">
                        {loadedRange || selectedTabTitle}
                        {activeTabMeta ? ` · ${activeTabMeta.rowCount}×${activeTabMeta.columnCount} grid` : ''}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        aria-label="Select sheet tab"
                        value={selectedTabTitle}
                        onChange={(e) => void loadTabValues(sheetMeta.spreadsheetId, e.target.value)}
                        className="h-9 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs font-semibold text-slate-900 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                      >
                        {sheetMeta.sheets.map((tab) => (
                          <option key={tab.sheetId} value={tab.title}>
                            {tab.title}
                          </option>
                        ))}
                      </select>

                      <button
                        type="button"
                        disabled={savedPredictions.length === 0 || !selectedTabTitle}
                        onClick={requestExportPredictions}
                        className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-emerald-600 px-3 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                      >
                        <Upload className="h-3.5 w-3.5" />
                        Export Saved Picks ({savedPredictions.length})
                      </button>

                      {isSafeGoogleUrl(sheetMeta.spreadsheetUrl) && (
                        <a
                          href={sheetMeta.spreadsheetUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex h-9 items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                        >
                          Open
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </div>
                  </div>

                  {/* Data Table */}
                  {valuesLoading ? (
                    <div className="h-44 animate-pulse rounded-lg bg-slate-100 dark:bg-slate-800/70" />
                  ) : sheetValues.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-slate-300 px-4 py-8 text-center text-xs text-slate-500 dark:border-slate-700 dark:text-slate-400">
                      Tab &ldquo;{selectedTabTitle}&rdquo; is currently empty. Append a row or export saved predictions above.
                    </div>
                  ) : (
                    <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-700">
                      <table className="w-full border-collapse text-left text-xs tabular-nums">
                        <thead className="bg-slate-50 dark:bg-slate-800/80">
                          <tr>
                            <th className="border-b border-r border-slate-200 px-2.5 py-2 font-mono text-[10px] text-slate-400 dark:border-slate-700">
                              #
                            </th>
                            {(sheetValues[0] || []).map((hdr, idx) => (
                              <th
                                key={idx}
                                className="whitespace-nowrap border-b border-slate-200 px-3 py-2 font-semibold text-slate-800 dark:border-slate-700 dark:text-slate-100"
                              >
                                {hdr || `Col ${idx + 1}`}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                          {sheetValues.slice(1, 51).map((row, rIdx) => (
                            <tr key={rIdx} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                              <td className="border-r border-slate-100 px-2.5 py-2 font-mono text-[10px] text-slate-400 dark:border-slate-800">
                                {rIdx + 2}
                              </td>
                              {(sheetValues[0] || []).map((_, cIdx) => (
                                <td
                                  key={cIdx}
                                  className="max-w-[220px] truncate px-3 py-2 text-slate-700 dark:text-slate-300"
                                >
                                  {row[cIdx] ?? ''}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {/* Append Row & Overwrite Range Controls */}
                  <div className="grid grid-cols-1 gap-3 border-t border-slate-100 pt-3 sm:grid-cols-2 dark:border-slate-800">
                    <form onSubmit={requestAppendCustomRow} className="space-y-1.5">
                      <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                        Append Row (comma-separated)
                      </label>
                      <div className="flex gap-1.5">
                        <input
                          type="text"
                          value={newRowCsv}
                          onChange={(e) => setNewRowCsv(e.target.value)}
                          placeholder="Match, Pick, Odds, Notes"
                          className="h-8 flex-1 rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                        />
                        <button
                          type="submit"
                          disabled={!newRowCsv.trim()}
                          className="h-8 rounded-md border border-emerald-600 bg-emerald-50 px-3 text-xs font-semibold text-emerald-800 hover:bg-emerald-100 disabled:opacity-50 dark:bg-emerald-950/40 dark:text-emerald-300"
                        >
                          Append
                        </button>
                      </div>
                    </form>

                    <form onSubmit={requestUpdateCellRange} className="space-y-1.5">
                      <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                        Overwrite Cell / Range (e.g., A2 or A2:C2)
                      </label>
                      <div className="flex gap-1.5">
                        <input
                          type="text"
                          value={editRange}
                          onChange={(e) => setEditRange(e.target.value)}
                          placeholder="A2"
                          className="h-8 w-20 rounded-md border border-slate-200 bg-white px-2 font-mono text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                        />
                        <input
                          type="text"
                          value={editCellValue}
                          onChange={(e) => setEditCellValue(e.target.value)}
                          placeholder="Value 1, Value 2"
                          className="h-8 flex-1 rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                        />
                        <button
                          type="submit"
                          disabled={!editRange.trim()}
                          className="h-8 rounded-md border border-amber-500 bg-amber-50 px-3 text-xs font-semibold text-amber-900 hover:bg-amber-100 disabled:opacity-50 dark:bg-amber-950/40 dark:text-amber-300"
                        >
                          Update
                        </button>
                      </div>
                    </form>
                  </div>
                </>
              )}
            </section>
          </div>
        )}
      </div>

      {/* Mandatory Confirmation Modal for All Mutating / Destructive Workspace Operations */}
      {confirmAction && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="workspace-confirm-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-[2px]"
        >
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-xl space-y-4 overscroll-contain dark:border-slate-700 dark:bg-slate-900">
            <div className="flex items-start gap-3">
              <div
                className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${
                  confirmAction.tone === 'danger'
                    ? 'bg-rose-50 text-rose-600 dark:bg-rose-950/50 dark:text-rose-400'
                    : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-400'
                }`}
              >
                <AlertTriangle className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="space-y-1 min-w-0">
                <h3
                  id="workspace-confirm-title"
                  className="font-display text-base font-bold text-slate-950 dark:text-white"
                >
                  {confirmAction.title}
                </h3>
                <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                  {confirmAction.description}
                </p>
                {confirmAction.details && confirmAction.details.length > 0 && (
                  <ul className="mt-2 max-h-32 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50 p-2 font-mono text-[11px] text-slate-700 space-y-1 dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-200">
                    {confirmAction.details.map((line, i) => (
                      <li key={i} className="truncate">
                        {line}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={confirmBusy}
                onClick={() => setConfirmAction(null)}
                className="min-h-[38px] rounded-lg border border-slate-200 bg-white px-4 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={confirmBusy}
                onClick={() => void executeConfirmedAction()}
                className={`min-h-[38px] rounded-lg px-4 text-xs font-semibold text-white disabled:opacity-50 ${
                  confirmAction.tone === 'danger'
                    ? 'bg-rose-600 hover:bg-rose-700'
                    : 'bg-emerald-600 hover:bg-emerald-700'
                }`}
              >
                {confirmBusy ? 'Working…' : confirmAction.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
