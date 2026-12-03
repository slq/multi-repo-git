import * as vscode from 'vscode';
import { Change, hunkInterval, hunkSignature } from './git';
import { Repo } from './model';

export interface Changelist {
  id: string;
  name: string;
}

export const DEFAULT_LIST = 'default';

export const fileKey = (repo: Repo, change: Change | string) => `${repo.root}\0${typeof change === 'string' ? change : change.path}`;

/** One changed block of a file, remembered so that it can be recognised after further edits. */
interface StoredHunk {
  /** Position in the HEAD version of the file (see hunkInterval). */
  s: number;
  e: number;
  /** Fingerprint of the removed and added lines. */
  sig: string;
  list: string;
}

interface Entry {
  /** The list of the file as a whole; for a file tracked by blocks, the list of its first block. */
  list: string;
  /** The HEAD blob the stored positions refer to. */
  base?: string;
  /** Present for modified text files, in the order of the file's current diff. */
  hunks?: StoredHunk[];
}

interface Stored {
  lists: Changelist[];
  activeId: string;
  assigned: [string, Entry | string][];
}

/**
 * IntelliJ-style changelists: named groups of changes, across all repositories. Kept per workspace.
 *
 * A modified text file is tracked block by block: a block of changed lines that appears joins the
 * active list, and a block that grows or shrinks stays in its list. So one file can have changes
 * in several lists. Every other change (added, deleted, renamed, binary) belongs to one list as a whole.
 */
export class ChangelistStore {
  lists: Changelist[];
  activeId: string;
  private readonly assigned = new Map<string, Entry>();

  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private saveTimer: NodeJS.Timeout | undefined;

  constructor(private readonly memento: vscode.Memento) {
    const stored = memento.get<Stored>('changelists');
    this.lists = stored?.lists?.length ? stored.lists : [{ id: DEFAULT_LIST, name: 'Changes' }];
    if (!this.lists.some(l => l.id === DEFAULT_LIST)) {
      this.lists.unshift({ id: DEFAULT_LIST, name: 'Changes' });
    }
    this.activeId = stored && this.lists.some(l => l.id === stored.activeId) ? stored.activeId : DEFAULT_LIST;
    const valid = (id: string) => (this.lists.some(l => l.id === id) ? id : DEFAULT_LIST);
    for (const [key, value] of stored?.assigned ?? []) {
      // Up to version 0.2 a file was stored with just the id of its list.
      const entry: Entry = typeof value === 'string' ? { list: value } : value;
      entry.list = valid(entry.list);
      entry.hunks?.forEach(h => (h.list = valid(h.list)));
      this.assigned.set(key, entry);
    }
  }

  get active(): Changelist {
    return this.get(this.activeId)!;
  }

  get(id: string): Changelist | undefined {
    return this.lists.find(l => l.id === id);
  }

  /** The active list first, then the others in the order they were created. */
  ordered(): Changelist[] {
    return [this.active, ...this.lists.filter(l => l.id !== this.activeId)];
  }

  /** The lists a file has changes in. */
  listsOf(key: string): string[] {
    const entry = this.assigned.get(key);
    if (!entry) {
      return [this.activeId];
    }
    return entry.hunks?.length ? [...new Set(entry.hunks.map(h => h.list))] : [entry.list];
  }

  /** The list of each block of a file, in the order of the file's diff; undefined for a file that is not tracked by blocks. */
  hunkLists(key: string): string[] | undefined {
    return this.assigned.get(key)?.hunks?.map(h => h.list);
  }

  create(name: string, makeActive: boolean): Changelist {
    const list = { id: `cl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, name };
    this.lists.push(list);
    if (makeActive) {
      this.activeId = list.id;
    }
    this.commit();
    return list;
  }

  rename(id: string, name: string): void {
    const list = this.get(id);
    if (list) {
      list.name = name;
      this.commit();
    }
  }

  setActive(id: string): void {
    if (this.get(id) && this.activeId !== id) {
      this.activeId = id;
      this.commit();
    }
  }

  /** Deletes a list; its changes move to the active list. The default list cannot be deleted. */
  remove(id: string): void {
    if (id === DEFAULT_LIST || !this.get(id)) {
      return;
    }
    this.lists = this.lists.filter(l => l.id !== id);
    if (this.activeId === id) {
      this.activeId = DEFAULT_LIST;
    }
    for (const entry of this.assigned.values()) {
      if (entry.list === id) {
        entry.list = this.activeId;
      }
      for (const h of entry.hunks ?? []) {
        if (h.list === id) {
          h.list = this.activeId;
        }
      }
    }
    this.commit();
  }

  /** Moves a file's changes to a list: those it has in `from`, or all of them when `from` is not given. */
  moveFile(key: string, from: string | undefined, to: string): void {
    this.moveFiles([{ key, from }], to);
  }

  moveFiles(files: { key: string; from?: string }[], to: string): void {
    if (!this.get(to)) {
      return;
    }
    for (const { key, from } of files) {
      const entry = this.assigned.get(key);
      if (!entry) {
        this.assigned.set(key, { list: to });
      } else if (entry.hunks?.length) {
        for (const h of entry.hunks) {
          if (!from || h.list === from) {
            h.list = to;
          }
        }
        entry.list = entry.hunks[0].list;
      } else {
        entry.list = to;
      }
    }
    this.commit();
  }

  /** Moves single blocks of a file, given by their position in the file's diff. */
  moveHunks(key: string, indices: number[], to: string): void {
    const hunks = this.assigned.get(key)?.hunks;
    if (!hunks || !this.get(to)) {
      return;
    }
    for (const i of indices) {
      if (hunks[i]) {
        hunks[i].list = to;
      }
    }
    this.assigned.get(key)!.list = hunks[0]?.list ?? to;
    this.commit();
  }

  /**
   * Brings the stored assignments in line with the current changes. A new change joins the
   * active list, a known one keeps its list, and one that is gone is forgotten.
   * Returns whether anything changed.
   */
  sync(repos: Repo[], scanned: boolean): boolean {
    let dirty = false;
    const settled = new Set<string>(); // repositories whose current status can be trusted
    const known = new Set<string>();
    const live = new Set<string>();
    for (const repo of repos) {
      known.add(repo.root);
      // While an update runs, local changes are stashed away for a moment: do not forget them.
      if (!repo.loaded || repo.busy || repo.status.error) {
        continue;
      }
      settled.add(repo.root);
      for (const change of repo.status.changes) {
        const key = fileKey(repo, change);
        live.add(key);
        if (change.kind === 'untracked') {
          continue;
        }
        const old = this.assigned.get(key);
        const next = this.place(repo, change, old);
        if (!old || JSON.stringify(old) !== JSON.stringify(next)) {
          this.assigned.set(key, next);
          dirty = true;
        }
      }
    }
    for (const key of [...this.assigned.keys()]) {
      const root = key.slice(0, key.indexOf('\0'));
      const gone = settled.has(root) ? !live.has(key) : scanned && !known.has(root);
      if (gone) {
        this.assigned.delete(key);
        dirty = true;
      }
    }
    if (dirty) {
      this.save();
    }
    return dirty;
  }

  private place(repo: Repo, change: Change, old: Entry | undefined): Entry {
    const diff = change.kind === 'modified' ? repo.diffs.get(change.path) : undefined;
    if (!diff) {
      // Not tracked by blocks. A renamed file stays in the list of its old name.
      const previous = change.origPath ? this.assigned.get(fileKey(repo, change.origPath))?.list : undefined;
      return { list: old?.list ?? previous ?? this.activeId };
    }
    const current = diff.hunks.map(h => ({ ...hunkInterval(h), sig: hunkSignature(h) }));
    let lists: string[];
    if (!old) {
      lists = current.map(() => this.activeId);
    } else if (!old.hunks) {
      lists = current.map(() => old.list);
    } else if (old.base === change.headOid) {
      // Same HEAD version, so positions are comparable: a block that overlaps or touches a
      // known block is that block after an edit; any other block is new.
      const known = old.hunks;
      lists = current.map(c => known.find(o => Math.max(o.s, c.s) <= Math.min(o.e, c.e))?.list ?? this.activeId);
    } else {
      // HEAD moved (a commit, an update, a checkout), so positions shifted: recognise the
      // blocks by their content instead.
      const bySignature = new Map<string, string[]>();
      for (const o of old.hunks) {
        bySignature.set(o.sig, [...(bySignature.get(o.sig) ?? []), o.list]);
      }
      const distinct = new Set(old.hunks.map(o => o.list));
      const fallback = distinct.size === 1 ? old.hunks[0].list : distinct.size === 0 ? old.list : this.activeId;
      lists = current.map(c => bySignature.get(c.sig)?.shift() ?? fallback);
    }
    const hunks = current.map((c, i) => ({ s: c.s, e: c.e, sig: c.sig, list: lists[i] }));
    return { list: hunks[0]?.list ?? old?.list ?? this.activeId, base: change.headOid, hunks };
  }

  private commit(): void {
    this.save();
    this.changed.fire();
  }

  private save(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      const stored: Stored = { lists: this.lists, activeId: this.activeId, assigned: [...this.assigned] };
      void this.memento.update('changelists', stored);
    }, 300);
  }
}
