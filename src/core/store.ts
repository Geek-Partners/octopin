import type {
  Author, Group, PageMeta, PastPage, PinTarget, Project, ProjectSummary, ServerEvent, Thread, VersionMeta, VersionRef,
} from '../shared/types.ts';

/** `board: ''` is the main board. */
export interface PageChanges { name?: string; x?: number; y?: number; width?: number; board?: string }

export interface BoardChanges { name?: string; position?: number }

export interface NewThread {
  version: VersionRef;
  pageId: string;
  x: number;
  y: number;
  body: string;
  target: PinTarget | null;
}

/** `unread: false` means the person has looked at it. */
export interface ThreadChanges { status?: Thread['status']; body?: string; reply?: string; unread?: false }

/** Everything the app remembers. Files today (file-store.ts); another home for comments can come later. */
export interface Store {
  listProjects(): Promise<ProjectSummary[]>;
  /** `group` is the id of a project folder, or '' (or missing) for none. */
  createProject(name: string, group?: string): Promise<Project>;
  /** Moves a project into a project folder, or out of all of them with ''. */
  moveProject(projectId: string, group: string): Promise<ProjectSummary>;

  listGroups(): Promise<Group[]>;
  createGroup(name: string): Promise<Group>;
  /** The real path of a group's logo, or null. */
  groupLogo(groupId: string): Promise<string | null>;
  getProject(projectId: string, version?: VersionRef): Promise<Project>;
  renameProject(projectId: string, name: string): Promise<Project>;

  readPage(projectId: string, pageId: string, version?: VersionRef): Promise<string>;
  /** Creates the page or replaces its HTML, always in the draft. */
  writePage(projectId: string, pageId: string, html: string, changes?: PageChanges): Promise<PageMeta>;
  /** Creates a page that is a picture (png, jpg, webp, gif or svg), or replaces its file. */
  writeFilePage(projectId: string, pageId: string, type: string, bytes: Buffer, changes?: PageChanges): Promise<PageMeta>;
  /** The file of a page that is a picture, the width it is shown at and its own size; null for an HTML page. */
  imagePage(projectId: string, version: VersionRef, pageId: string): Promise<import('./file-store.ts').ImagePage | null>;
  updatePage(projectId: string, pageId: string, changes: PageChanges): Promise<PageMeta>;
  deletePage(projectId: string, pageId: string): Promise<void>;
  /** Renames a board ('' is the main board) or moves it to another place in the order, counted from 1 after the main board. */
  changeBoard(projectId: string, board: string, changes: BoardChanges): Promise<Project>;
  /** Takes every page of a board out of the draft, into the trash; returns their ids. */
  deleteBoard(projectId: string, board: string): Promise<string[]>;
  /** The real path of a file in pages/ or assets/, or null when it may not or cannot be served. */
  resolveFile(projectId: string, version: VersionRef, segments: string[]): Promise<string | null>;

  /** Earlier states of a draft page that differ from now, newest first. One is kept before each rewrite and at each comment. */
  listPast(projectId: string, pageId: string): Promise<PastPage[]>;
  /** The real path of a kept copy, or null. */
  resolvePast(projectId: string, pageId: string, pastId: string): Promise<string | null>;

  listThreads(projectId: string, version: VersionRef): Promise<Thread[]>;
  addThread(projectId: string, thread: NewThread, author: Author): Promise<Thread>;
  addReply(projectId: string, threadId: string, body: string, author: Author): Promise<Thread>;
  /** `reply` is added together with the change, so nobody sees one without the other. */
  updateThread(
    projectId: string, threadId: string, changes: ThreadChanges, author: Author,
  ): Promise<Thread>;
  deleteThread(projectId: string, threadId: string): Promise<void>;

  /** Freezes the draft as the next version. `carryOpen` keeps open comments on the draft. */
  publish(projectId: string, options: { label?: string; carryOpen: boolean }): Promise<VersionMeta>;

  /** Returns a function that stops listening. */
  onEvent(listener: (event: ServerEvent) => void): () => void;
  close(): Promise<void>;
}
