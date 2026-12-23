/**
 * Client-side Google Tasks & Google Sheets (via Drive metadata) API helpers.
 * Uses only the in-memory OAuth access token obtained via Firebase Auth popup.
 */

export class WorkspaceAuthError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'WorkspaceAuthError';
    this.status = status;
  }
}

export interface GoogleTaskList {
  id: string;
  title: string;
  updated?: string;
}

export interface GoogleTaskItem {
  id: string;
  title: string;
  notes?: string;
  status: 'needsAction' | 'completed';
  due?: string;
  updated?: string;
  completed?: string;
  webViewLink?: string;
}

export interface GoogleSpreadsheetSummary {
  id: string;
  name: string;
  modifiedTime?: string;
  webViewLink?: string;
}

export interface GoogleSheetTabMeta {
  sheetId: number;
  title: string;
  index: number;
  rowCount: number;
  columnCount: number;
}

export interface GoogleSpreadsheetMetadata {
  spreadsheetId: string;
  title: string;
  spreadsheetUrl?: string;
  sheets: GoogleSheetTabMeta[];
}

function escapeSheetTitle(sheetTitle: string): string {
  return `'${sheetTitle.replace(/'/g, "''")}'`;
}

async function workspaceFetch<T>(
  url: string,
  accessToken: string,
  init: RequestInit = {},
): Promise<T> {
  if (!accessToken) {
    throw new WorkspaceAuthError('Google Workspace access token is missing. Please sign in.', 401);
  }
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${accessToken}`);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, { ...init, headers });
  if (res.status === 401 || res.status === 403) {
    let detail = res.status === 401
      ? 'Your Google session expired. Please reconnect your Google account.'
      : 'Permission denied by Google API. Please reconnect and grant Tasks & Sheets access.';
    try {
      const errJson = (await res.json()) as { error?: { message?: string } };
      if (errJson?.error?.message) {
        detail = errJson.error.message;
      }
    } catch {
      // keep default detail
    }
    throw new WorkspaceAuthError(detail, res.status);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const text = await res.text();
  if (!res.ok) {
    let detail = `Google API request failed (${res.status})`;
    try {
      const errJson = JSON.parse(text) as { error?: { message?: string } };
      if (errJson?.error?.message) {
        detail = errJson.error.message;
      }
    } catch {
      if (text) detail = text.slice(0, 180);
    }
    throw new Error(detail);
  }

  if (!text) return undefined as T;
  return JSON.parse(text) as T;
}

/* -------------------------------------------------------------------------- */
/* Google Tasks API                                                           */
/* -------------------------------------------------------------------------- */

export async function listTaskLists(accessToken: string): Promise<GoogleTaskList[]> {
  const data = await workspaceFetch<{ items?: GoogleTaskList[] }>(
    'https://tasks.googleapis.com/tasks/v1/users/@me/lists?maxResults=50',
    accessToken,
  );
  return Array.isArray(data?.items) ? data.items : [];
}

export async function listTasks(
  accessToken: string,
  taskListId: string,
  { showCompleted = false }: { showCompleted?: boolean } = {},
): Promise<GoogleTaskItem[]> {
  const params = new URLSearchParams({
    maxResults: '100',
    showCompleted: showCompleted ? 'true' : 'false',
    showHidden: 'false',
  });
  const data = await workspaceFetch<{ items?: GoogleTaskItem[] }>(
    `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(taskListId)}/tasks?${params.toString()}`,
    accessToken,
  );
  return Array.isArray(data?.items) ? data.items : [];
}

export async function createTask(
  accessToken: string,
  taskListId: string,
  payload: { title: string; notes?: string; dueDate?: string },
): Promise<GoogleTaskItem> {
  const body: Record<string, string> = {
    title: payload.title.trim(),
  };
  if (payload.notes?.trim()) {
    body.notes = payload.notes.trim();
  }
  if (payload.dueDate && /^\d{4}-\d{2}-\d{2}$/.test(payload.dueDate)) {
    body.due = `${payload.dueDate}T00:00:00.000Z`;
  }
  return workspaceFetch<GoogleTaskItem>(
    `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(taskListId)}/tasks`,
    accessToken,
    {
      method: 'POST',
      body: JSON.stringify(body),
    },
  );
}

export async function updateTask(
  accessToken: string,
  taskListId: string,
  taskId: string,
  patch: Partial<Pick<GoogleTaskItem, 'title' | 'notes' | 'status' | 'due'>>,
): Promise<GoogleTaskItem> {
  const body: Record<string, string | null> = {};
  if (patch.title !== undefined) body.title = patch.title.trim();
  if (patch.notes !== undefined) body.notes = patch.notes;
  if (patch.status !== undefined) body.status = patch.status;
  if (patch.due !== undefined) body.due = patch.due;
  return workspaceFetch<GoogleTaskItem>(
    `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(taskListId)}/tasks/${encodeURIComponent(taskId)}`,
    accessToken,
    {
      method: 'PATCH',
      body: JSON.stringify(body),
    },
  );
}

export async function deleteTask(
  accessToken: string,
  taskListId: string,
  taskId: string,
): Promise<void> {
  await workspaceFetch<void>(
    `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(taskListId)}/tasks/${encodeURIComponent(taskId)}`,
    accessToken,
    { method: 'DELETE' },
  );
}

/* -------------------------------------------------------------------------- */
/* Google Drive & Google Sheets API                                           */
/* -------------------------------------------------------------------------- */

export async function listSpreadsheets(
  accessToken: string,
  searchTerm = '',
): Promise<GoogleSpreadsheetSummary[]> {
  const cleanSearch = searchTerm.trim().replace(/['\\]/g, '\\$&');
  const qParts = [
    "mimeType = 'application/vnd.google-apps.spreadsheet'",
    'trashed = false',
  ];
  if (cleanSearch) {
    qParts.push(`name contains '${cleanSearch}'`);
  }
  const params = new URLSearchParams({
    q: qParts.join(' and '),
    pageSize: '40',
    orderBy: 'modifiedTime desc',
    fields: 'files(id,name,modifiedTime,webViewLink)',
  });
  const data = await workspaceFetch<{ files?: GoogleSpreadsheetSummary[] }>(
    `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
    accessToken,
  );
  return Array.isArray(data?.files) ? data.files : [];
}

export async function getSpreadsheetMetadata(
  accessToken: string,
  spreadsheetId: string,
): Promise<GoogleSpreadsheetMetadata> {
  const params = new URLSearchParams({
    fields: 'spreadsheetId,properties.title,spreadsheetUrl,sheets.properties(sheetId,title,index,gridProperties)',
  });
  const data = await workspaceFetch<{
    spreadsheetId: string;
    properties?: { title?: string };
    spreadsheetUrl?: string;
    sheets?: Array<{
      properties?: {
        sheetId?: number;
        title?: string;
        index?: number;
        gridProperties?: { rowCount?: number; columnCount?: number };
      };
    }>;
  }>(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?${params.toString()}`,
    accessToken,
  );

  const sheets: GoogleSheetTabMeta[] = Array.isArray(data?.sheets)
    ? data.sheets.map((s, idx) => ({
        sheetId: s?.properties?.sheetId ?? idx,
        title: s?.properties?.title || `Tab ${idx + 1}`,
        index: s?.properties?.index ?? idx,
        rowCount: s?.properties?.gridProperties?.rowCount ?? 0,
        columnCount: s?.properties?.gridProperties?.columnCount ?? 0,
      }))
    : [];

  return {
    spreadsheetId: data.spreadsheetId,
    title: data?.properties?.title || 'Untitled Spreadsheet',
    spreadsheetUrl: data?.spreadsheetUrl,
    sheets,
  };
}

export async function getSheetValues(
  accessToken: string,
  spreadsheetId: string,
  sheetTitle: string,
  cellRange = 'A1:Z200',
): Promise<{ range: string; values: string[][] }> {
  const a1Range = `${escapeSheetTitle(sheetTitle)}!${cellRange}`;
  const data = await workspaceFetch<{ range?: string; values?: unknown[][] }>(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(a1Range)}`,
    accessToken,
  );
  const rows = Array.isArray(data?.values)
    ? data.values.map((row) => (Array.isArray(row) ? row.map((cell) => String(cell ?? '')) : []))
    : [];
  return {
    range: data?.range || a1Range,
    values: rows,
  };
}

export async function createSpreadsheet(
  accessToken: string,
  title: string,
  initialTabTitle = 'Apex90 Predictions',
  headerRow?: string[],
): Promise<GoogleSpreadsheetMetadata> {
  const created = await workspaceFetch<{
    spreadsheetId: string;
    properties?: { title?: string };
    spreadsheetUrl?: string;
    sheets?: Array<{
      properties?: {
        sheetId?: number;
        title?: string;
        index?: number;
        gridProperties?: { rowCount?: number; columnCount?: number };
      };
    }>;
  }>(
    'https://sheets.googleapis.com/v4/spreadsheets',
    accessToken,
    {
      method: 'POST',
      body: JSON.stringify({
        properties: { title: title.trim() },
        sheets: [{ properties: { title: initialTabTitle.trim() || 'Predictions' } }],
      }),
    },
  );

  const tabName = created?.sheets?.[0]?.properties?.title || initialTabTitle.trim() || 'Predictions';
  if (headerRow && headerRow.length > 0) {
    await appendSheetRows(accessToken, created.spreadsheetId, tabName, [headerRow]);
  }

  return getSpreadsheetMetadata(accessToken, created.spreadsheetId);
}

export async function appendSheetRows(
  accessToken: string,
  spreadsheetId: string,
  sheetTitle: string,
  rows: Array<Array<string | number>>,
): Promise<{ updatedRows: number; updatedRange: string }> {
  const a1Range = `${escapeSheetTitle(sheetTitle)}!A1`;
  const params = new URLSearchParams({
    valueInputOption: 'USER_ENTERED',
    insertDataOption: 'INSERT_ROWS',
  });
  const data = await workspaceFetch<{
    updates?: { updatedRows?: number; updatedRange?: string };
  }>(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(a1Range)}:append?${params.toString()}`,
    accessToken,
    {
      method: 'POST',
      body: JSON.stringify({ values: rows }),
    },
  );
  return {
    updatedRows: data?.updates?.updatedRows ?? rows.length,
    updatedRange: data?.updates?.updatedRange || a1Range,
  };
}

export async function updateSheetRange(
  accessToken: string,
  spreadsheetId: string,
  sheetTitle: string,
  cellRange: string,
  values: Array<Array<string | number>>,
): Promise<{ updatedCells: number; updatedRange: string }> {
  const cleanCellRange = cellRange.trim().replace(/^!/, '') || 'A1';
  const a1Range = `${escapeSheetTitle(sheetTitle)}!${cleanCellRange}`;
  const params = new URLSearchParams({ valueInputOption: 'USER_ENTERED' });
  const data = await workspaceFetch<{ updatedCells?: number; updatedRange?: string }>(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(a1Range)}?${params.toString()}`,
    accessToken,
    {
      method: 'PUT',
      body: JSON.stringify({ values }),
    },
  );
  return {
    updatedCells: data?.updatedCells ?? 0,
    updatedRange: data?.updatedRange || a1Range,
  };
}
