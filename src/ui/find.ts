// Matching for the quick search. No ranking magic: the whole name, then the start of one, then the start of a word, then anywhere.

export type Kind = 'project' | 'page' | 'frame' | 'comment';

export interface Found<P> {
  kind: Kind;
  /** The project it belongs to. */
  group: string;
  text: string;
  /** Searched too, but not shown. */
  more?: string;
  detail: string;
  place: P;
}

const LIMIT = 60;
const KINDS: Kind[] = ['project', 'page', 'frame', 'comment'];

/** Without case, accents and Hebrew vowel marks. */
const plain = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

/** Every word has to be there, in any order. With nothing typed: what is in the open project, then the projects. */
export function find<P>(items: Found<P>[], query: string, current?: string): Found<P>[] {
  const asked = plain(query).trim();
  const words = asked.split(/\s+/).filter(Boolean);
  const rated = items.flatMap((item) => {
    if (!words.length) {
      if (item.kind === 'comment' || (item.kind !== 'project' && item.group !== current)) return [];
      return [{ item, rank: item.kind === 'project' ? 1 : 0 }];
    }
    const name = plain(item.text);
    const all = `${name}\n${plain(item.more ?? '')}\n${plain(item.detail)}`;
    if (!words.every((word) => all.includes(word))) return [];
    const at = name.indexOf(asked);
    const rank = name === asked ? -1 : at === 0 ? 0 : at > 0 && !/[\p{L}\p{N}]/u.test(name[at - 1]!) ? 1 : words.every((word) => name.includes(word)) ? 2 : 3;
    return [{ item, rank: rank + (item.kind === 'comment' ? 0.5 : 0) }];
  });
  const elsewhere = (item: Found<P>) => Number(item.group !== current);
  return rated
    .sort((a, b) => a.rank - b.rank || elsewhere(a.item) - elsewhere(b.item) || KINDS.indexOf(a.item.kind) - KINDS.indexOf(b.item.kind))
    .slice(0, LIMIT)
    .map(({ item }) => item);
}
