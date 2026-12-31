import type {
  ApiError, AppConfig, Author, Group, PageMeta, PastPage, PinTarget, Project, ProjectSummary, SyncStatus, Thread, VersionMeta, VersionRef,
} from '../shared/types.ts';

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: method === 'GET' ? undefined : { 'Content-Type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
  } catch {
    throw new Error('Octopin is not answering.');
  }
  const json = (await response.json().catch(() => null)) as (T & Partial<ApiError>) | null;
  if (!response.ok) throw new Error(json?.error?.message ?? `The server answered with error ${response.status}.`);
  return json as T;
}

const at = (id: string, rest = '') => `/projects/${encodeURIComponent(id)}${rest}`;

export interface NewThread {
  version: VersionRef;
  pageId: string;
  x: number;
  y: number;
  body: string;
  target: PinTarget | null;
}

export const api = {
  config: () => call<AppConfig>('GET', '/config'),
  sync: () => call<SyncStatus>('GET', '/sync'),
  renameMe: (name: string) => call<Author>('PATCH', '/me', { name }),
  projects: () => call<ProjectSummary[]>('GET', '/projects'),
  createProject: (name: string, group: string) => call<Project>('POST', '/projects', { name, group }),
  moveProject: (id: string, group: string) => call<ProjectSummary>('POST', at(id, '/move'), { group }),
  groups: () => call<Group[]>('GET', '/groups'),
  createGroup: (name: string) => call<Group>('POST', '/groups', { name }),
  project: (id: string, version: VersionRef) => call<Project>('GET', at(id, `?version=${version}`)),
  movePage: (id: string, pageId: string, to: { x: number; y: number }) =>
    call<PageMeta>('PATCH', at(id, `/pages/${encodeURIComponent(pageId)}`), to),
  past: (id: string, pageId: string) => call<PastPage[]>('GET', at(id, `/pages/${encodeURIComponent(pageId)}/past`)),
  threads: (id: string, version: VersionRef) => call<Thread[]>('GET', at(id, `/threads?version=${version}`)),
  createThread: (id: string, thread: NewThread) => call<Thread>('POST', at(id, '/threads'), thread),
  reply: (id: string, threadId: string, body: string) =>
    call<Thread>('POST', at(id, `/threads/${threadId}/replies`), { body }),
  setStatus: (id: string, threadId: string, status: Thread['status']) =>
    call<Thread>('PATCH', at(id, `/threads/${threadId}`), { status }),
  markSeen: (id: string, threadId: string) => call<Thread>('PATCH', at(id, `/threads/${threadId}`), { unread: false }),
  deleteThread: (id: string, threadId: string) => call<{ ok: true }>('DELETE', at(id, `/threads/${threadId}`)),
  publish: (id: string, label: string, carryOpen: boolean) =>
    call<VersionMeta>('POST', at(id, '/publish'), { label: label || undefined, carryOpen }),
};

/** With `past`, an earlier state of a draft page. */
export const pageUrl = (config: AppConfig, projectId: string, version: VersionRef, page: PageMeta, past?: PastPage) => {
  const address = (of: VersionRef, query: string) =>
    `${config.pagesBaseUrl}${encodeURIComponent(projectId)}/${of}/pages/${encodeURIComponent(page.id)}.html?${query}`;
  if (!past) return address(version, `rev=${encodeURIComponent(page.rev)}`);
  return past.version ? address(past.version, `rev=v${past.version}`) : address('draft', `past=${encodeURIComponent(past.id)}`);
};
