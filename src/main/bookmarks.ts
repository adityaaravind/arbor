import { JsonStore } from './store';
import { nodeId } from '../shared/trails';
import { mergeBookmarks, type Bookmark, type ImportedBookmark } from '../shared/import';

/** Bookmarks: a small JSON list in the profile (bookmarks.json). Filled by imports and "Bookmark this page". */
export class BookmarkStore {
  private store = new JsonStore<{ items: Bookmark[] }>('bookmarks', { items: [] });

  private get items(): Bookmark[] {
    if (!Array.isArray(this.store.data.items)) this.store.data.items = [];
    return this.store.data.items;
  }

  list(q = '', limit = 500): Bookmark[] {
    const s = q.trim().toLowerCase();
    const all = s ? this.items.filter(b => `${b.title} ${b.url} ${b.folder}`.toLowerCase().includes(s)) : this.items;
    return all.slice(0, limit);
  }

  count(): number { return this.items.length; }

  has(url: string): boolean {
    const id = nodeId(url);
    return !!id && this.items.some(b => nodeId(b.url) === id);
  }

  add(url: string, title: string): boolean {
    const r = mergeBookmarks(this.items, [{ url, title: title || url, folder: '' }], 'arbor', nodeId);
    if (r.added) this.store.save();
    return r.added > 0;
  }

  /** Idempotent: URLs already bookmarked are skipped. */
  import(list: ImportedBookmark[], source: string): { added: number; existing: number } {
    const r = mergeBookmarks(this.items, list, source, nodeId);
    this.store.save();
    return r;
  }

  remove(id: string): void {
    const before = this.items.length;
    this.store.data.items = this.items.filter(b => b.id !== id);
    if (this.store.data.items.length !== before) this.store.save();
  }

  flush(): void { this.store.flush(); }
}
