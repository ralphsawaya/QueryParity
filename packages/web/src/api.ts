import type {
  AppInfo,
  ClusterRole,
  ConnectionsState,
  ConnectRequest,
  Facets,
  Page,
  PatternDetail,
  PatternFilters,
  PatternSortKey,
  PatternSummary,
  ResultInfo,
  RulesState,
  RunInfo,
  RunOptions,
  RunPreview,
  RunScope,
  UploadInfo,
  ValueSetRow,
} from '@queryparity/shared';

/** An error the server explained in plain words. */
export class ApiFailure extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, init);
  } catch {
    throw new ApiFailure(0, 'QueryParity is not answering. Check that it is still running in your terminal.');
  }
  if (!response.ok) {
    let message = `The request failed (${response.status}).`;
    try {
      const body = (await response.json()) as { error?: unknown };
      if (typeof body.error === 'string') message = body.error;
    } catch {
      // Keep the generic message.
    }
    throw new ApiFailure(response.status, message);
  }
  return (await response.json()) as T;
}

function json(method: string, body?: unknown): RequestInit {
  return body === undefined
    ? { method }
    : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

function queryString(values: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined || value === '' || value === false) continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

export interface PatternQuery {
  filters: PatternFilters;
  sort: PatternSortKey;
  descending: boolean;
}

export interface ValueSetQuery {
  search: string;
  status: string;
  risk: boolean;
  sort: string;
  descending: boolean;
}

export const PAGE_SIZE = 200;

export const api = {
  info: () => request<AppInfo>('/api/info'),

  uploads: () => request<UploadInfo[]>('/api/uploads'),
  processUpload: (id: number) => request<UploadInfo>(`/api/uploads/${id}/process`, json('POST')),
  clearUploads: () => request<{ ok: true }>('/api/uploads', json('DELETE')),

  facets: (uploadId: number) => request<Facets>(`/api/uploads/${uploadId}/facets`),
  patterns: (uploadId: number, query: PatternQuery, offset: number) =>
    request<Page<PatternSummary>>(
      `/api/uploads/${uploadId}/patterns${queryString({
        ...query.filters,
        sort: query.sort,
        dir: query.descending ? 'desc' : 'asc',
        offset,
        limit: PAGE_SIZE,
      })}`,
    ),
  pattern: (id: number) => request<PatternDetail>(`/api/patterns/${id}`),
  valueSets: (patternId: number, query: ValueSetQuery, offset: number) =>
    request<Page<ValueSetRow>>(
      `/api/patterns/${patternId}/value-sets${queryString({
        search: query.search,
        status: query.status,
        risk: query.risk,
        sort: query.sort,
        dir: query.descending ? 'desc' : 'asc',
        offset,
        limit: PAGE_SIZE,
      })}`,
    ),
  result: (id: number) => request<ResultInfo>(`/api/results/${id}`),

  connections: () => request<ConnectionsState>('/api/connections'),
  connect: (role: ClusterRole, body: ConnectRequest) =>
    request<ConnectionsState>(`/api/connections/${role}`, json('PUT', body)),
  disconnect: (role: ClusterRole) => request<ConnectionsState>(`/api/connections/${role}`, json('DELETE')),

  previewRun: (uploadId: number, scope: RunScope) =>
    request<RunPreview>('/api/runs/preview', json('POST', { uploadId, scope })),
  startRun: (uploadId: number, scope: RunScope, options: RunOptions) =>
    request<RunInfo>('/api/runs', json('POST', { uploadId, scope, options })),
  runs: (uploadId: number) => request<RunInfo[]>(`/api/uploads/${uploadId}/runs`),
  controlRun: (id: number, action: 'pause' | 'resume' | 'cancel') =>
    request<RunInfo>(`/api/runs/${id}/${action}`, json('POST')),

  rules: () => request<RulesState>('/api/rules'),
  reloadRules: () => request<RulesState>('/api/rules/reload', json('POST')),

  reportUrl: (uploadId: number, format: 'html' | 'json', runId: number | null) =>
    `/api/uploads/${uploadId}/report${queryString({ format, runId: runId ?? undefined })}`,
};

/**
 * Sends a log file with upload progress. `fetch` cannot report how much of a request body has
 * been sent, so this one call uses XMLHttpRequest.
 */
export function uploadLog(file: File, onProgress: (fraction: number) => void): Promise<UploadInfo> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append('file', file, file.name);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/uploads');
    xhr.responseType = 'json';
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress(event.loaded / event.total);
    };
    xhr.onerror = () =>
      reject(new ApiFailure(0, 'The upload was interrupted. Check that QueryParity is still running, then try again.'));
    xhr.onload = () => {
      const body = xhr.response as (UploadInfo & { error?: string }) | null;
      if (xhr.status >= 200 && xhr.status < 300 && body) resolve(body);
      else reject(new ApiFailure(xhr.status, body?.error ?? `The upload failed (${xhr.status}).`));
    };
    xhr.send(form);
  });
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
