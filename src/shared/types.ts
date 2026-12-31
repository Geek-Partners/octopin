// The contract between the core server, the web UI, the desktop shell and the MCP tools.
// Change it only together with every side that uses it.

/** "draft" is the live working copy; a number is a frozen, published version. */
export type VersionRef = 'draft' | number;

export interface Author {
  id: string;
  name: string;
  kind: 'person' | 'ai';
}

export interface PageMeta {
  /** File name without .html, for example "home". Matches /^[a-z0-9][a-z0-9-_]{0,63}$/i. */
  id: string;
  name: string;
  /** Canvas position of the frame's top-left corner, in canvas pixels. */
  x: number;
  y: number;
  /** Viewport width the page is rendered at: 1440, 768, 390 or any custom value (240-10000). */
  width: number;
  /** The board the page is on. Missing: the main board. */
  board?: string;
  /** For a page that is a picture instead of HTML: its file in pages/, for example "logo.png". */
  file?: string;
  /** Changes whenever the HTML or an asset changes; used to reload the iframe. */
  rev: string;
}

export interface VersionMeta {
  number: number;
  label: string;
  publishedAt: string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  /** Folder inside the library, for example "acme-site" or "Acme/acme-site". */
  folder: string;
  /** The project folder it is in, or '' for none. */
  group: string;

  pageCount: number;
  openThreads: number;
  /** Comments with something from Claude that the person has not looked at yet. */
  unreadThreads: number;
  updatedAt: string;
}

/** A project folder: a folder in the library that holds projects. */
export interface Group {
  /** Its folder name in the library. */
  id: string;
  name: string;
  /** Has a logo file (logo.svg, .png, .jpg or .webp in its folder). */
  logo: boolean;
  /** Changes when the logo does; for reloading it. */
  logoRev: string;
}

export interface Project {
  id: string;
  name: string;
  folder: string;
  /** Pages of the version that was asked for. */
  version: VersionRef;
  pages: PageMeta[];
  /**
   * The boards in use, in order. A board is one canvas of a project.
   * '' is the main board, for pages without one.
   */
  boards: string[];
  versions: VersionMeta[];
}

/** The HTML element under a pin, so the AI knows what a comment is about. */
export interface PinTarget {
  selector: string;
  tag: string;
  text: string;
}

export interface Reply {
  id: string;
  author: Author;
  body: string;
  createdAt: string;
}

export interface Thread {
  id: string;
  /** Short number shown to people: #1, #2 ... unique in a project. */
  number: number;
  version: VersionRef;
  pageId: string;
  /** Percent (0-100) of the page's width and height. */
  x: number;
  y: number;
  target: PinTarget | null;
  author: Author;
  body: string;
  status: 'open' | 'resolved';
  resolvedBy: Author | null;
  createdAt: string;
  updatedAt: string;
  replies: Reply[];
  /** Claude wrote or closed this since the person last opened it. */
  unread?: boolean;
  /** The page as it was when the comment was written: the id of a PastPage. */
  before?: string;
}

/** An earlier state of a draft page that differs from how it is now. */
export interface PastPage {
  /** Of a kept copy, or "v2" for a published version. */
  id: string;
  /** When the copy was made or the version published. */
  at: string;
  version: number | null;
  width: number;
}

export interface AppConfig {
  /** Base URL of the pages origin, ending with "/" and holding the unguessable key. */
  pagesBaseUrl: string;
  me: Author;
  mcp: { url: string; token: string };
  /** The library folder as the person knows it on their computer, for display only. */
  libraryLabel: string;
  /** Where copied links point: this Octopin. */
  linkBase: string;
}

/** Sent over GET /api/events (server-sent events), one JSON object per message. */
/** The background sync with the server copy of the library. `off` when this Octopin has none. */
export interface SyncStatus {
  state: 'off' | 'working' | 'ok' | 'offline' | 'paused' | 'error';
  /** The server's name, for example "homeserver". */
  server: string | null;
  lastOk: string | null;
  /** Files still to copy or merge. */
  pending: number;
  message: string | null;
  /** Files changed on both sides that could not be merged since the app started (this computer's copy was kept). */
  conflicts: number;
}

export type ServerEvent =
  | { type: 'projects' }
  | { type: 'project'; projectId: string }
  | { type: 'threads'; projectId: string };

export interface ApiError {
  error: { code: string; message: string };
}

// ---- Messages between the canvas and the bridge script inside each page iframe ----

export type ToPage =
  | { dr: 1; type: 'measure' }
  | { dr: 1; type: 'locate'; requestId: string; xPct: number; yPct: number };

export type FromPage =
  | { dr: 1; type: 'size'; width: number; height: number }
  | { dr: 1; type: 'located'; requestId: string; target: PinTarget | null }
  /** Keys and zoom or pan gestures made while the pointer is inside the page. */
  | { dr: 1; type: 'key'; key: string; shift: boolean; meta: boolean }
  | { dr: 1; type: 'wheel'; dx: number; dy: number; zoom: boolean; xPct: number; yPct: number };

/** Implemented with playwright-core in the container; optional, so the core also runs without a browser. */
export interface Screenshotter {
  capture(url: string, width: number): Promise<Buffer>;
}
