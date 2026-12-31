// Links to a place in Octopin: a frame, a page (board) or a comment. Pasted to Claude, it
// goes straight there with open_link instead of searching the whole library.
import type { AppConfig, VersionRef } from '../shared/types.ts';
import { notify } from './kit.tsx';

export function linkTo(config: AppConfig, projectId: string, version: VersionRef, query: Record<string, string> = {}): string {
  const search = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== '')).toString().replace(/\+/g, '%20');
  return `${config.linkBase}/#/p/${encodeURIComponent(projectId)}${version === 'draft' ? '' : `/${version}`}${search && `?${search}`}`;
}

/** The clipboard API needs a secure page; http://homeserver is not one, so there the old way is used. */
export async function copyLink(link: string, what: string): Promise<void> {
  try {
    if (!navigator.clipboard) throw new Error('no clipboard');
    await navigator.clipboard.writeText(link);
  } catch {
    const area = document.createElement('textarea');
    area.value = link;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;top:-1000px;opacity:0';
    document.body.append(area);
    area.select();
    const done = document.execCommand('copy');
    area.remove();
    if (!done) return notify(`Could not copy the link: ${link}`);
  }
  notify(`Link to ${what} copied`);
}
