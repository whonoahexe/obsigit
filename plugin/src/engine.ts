import { merge3 } from "./merge.ts";

// The sync algorithm, independent of Obsidian so it can be tested with an in-memory vault.
//
// Every file has a "base": the hash both this device and the server agreed on at the last sync.
// Each pass compares local hash, remote hash and base per path:
//   only local changed  -> push (compare-and-set against base; on 409, treat as both changed)
//   only remote changed -> download and write
//   both changed        -> text: three-way merge against the base, write locally, push
//                          binary: keep both, local copy renamed "<name> (conflict <date>).<ext>"
// Writes to the vault are guarded: if the file changed since it was read (you were typing), the
// write is skipped and the path is retried on the next pass, so keystrokes are never overwritten.

export interface LocalFile {
  path: string;
  mtime: number;
  size: number;
}

export interface Local {
  list(): Promise<LocalFile[]>;
  read(path: string): Promise<ArrayBuffer | null>;
  stat(path: string): Promise<{ mtime: number; size: number } | null>;
  /** Write `data` only if the file's current content equals `expect` (null = file must not exist). */
  write(path: string, data: ArrayBuffer, expect: ArrayBuffer | null): Promise<boolean>;
  /** Delete only if the file's current content equals `expect`. */
  remove(path: string, expect: ArrayBuffer): Promise<boolean>;
}

export interface HttpResponse {
  status: number;
  json: unknown;
  arrayBuffer: ArrayBuffer;
}

export type Http = (method: string, path: string, body?: ArrayBuffer | string) => Promise<HttpResponse>;

export interface FileState {
  hash: string;
  mtime: number;
  size: number;
}

export interface SyncState {
  lastSeq: number;
  files: Record<string, FileState>;
}

export interface SyncResult {
  pushed: string[];
  pulled: string[];
  merged: string[];
  conflicts: string[];
  deferred: string[];
  errors: { path: string; error: string }[];
}

const TEXT_EXT = new Set(["md", "txt", "canvas", "base", "json", "css", "csv", "js", "ts", "html", "svg", "yaml", "yml"]);
export const isText = (path: string) => TEXT_EXT.has(path.split(".").pop()?.toLowerCase() ?? "");

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { ignoreBOM: true });

export async function sha256(data: ArrayBuffer): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function toBuffer(s: string): ArrayBuffer {
  const u = enc.encode(s);
  return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
}

/** Thrown when a file changed under us mid-pass; the path is retried next pass. */
class Deferred extends Error {}

export function conflictPath(path: string, now = new Date()): string {
  const date = now.toISOString().slice(0, 19).replace("T", " ").replace(/:/g, "");
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  if (dot > slash + 1) return `${path.slice(0, dot)} (conflict ${date})${path.slice(dot)}`;
  return `${path} (conflict ${date})`;
}

export class SyncEngine {
  local: Local;
  http: Http;
  state: SyncState;
  result!: SyncResult;

  constructor(local: Local, http: Http, state: SyncState) {
    this.local = local;
    this.http = http;
    this.state = state;
  }

  async sync(): Promise<SyncResult> {
    this.result = { pushed: [], pulled: [], merged: [], conflicts: [], deferred: [], errors: [] };

    const res = await this.http("GET", `/changes?since=${this.state.lastSeq}`);
    if (res.status !== 200) throw new Error(`changes: HTTP ${res.status} ${JSON.stringify(res.json)}`);
    const { seq, changes } = res.json as { seq: number; changes: { path: string; hash: string | null }[] };
    const remote = new Map<string, string | null>();
    for (const c of changes) remote.set(c.path, c.hash);

    const localHash = new Map<string, string>();
    const localStat = new Map<string, LocalFile>();
    for (const f of await this.local.list()) {
      localStat.set(f.path, f);
      const st = this.state.files[f.path];
      if (st && st.mtime === f.mtime && st.size === f.size) {
        localHash.set(f.path, st.hash);
      } else {
        const data = await this.local.read(f.path);
        if (data) localHash.set(f.path, await sha256(data));
      }
    }

    const paths = new Set([...localHash.keys(), ...remote.keys(), ...Object.keys(this.state.files)]);
    let clean = true;
    for (const path of [...paths].sort()) {
      const base = this.state.files[path]?.hash ?? null;
      const loc = localHash.get(path) ?? null;
      const rem = remote.has(path) ? remote.get(path)! : base;
      try {
        await this.reconcile(path, loc, rem, localStat.get(path), 0);
      } catch (e) {
        clean = false;
        if (e instanceof Deferred) this.result.deferred.push(path);
        else this.result.errors.push({ path, error: e instanceof Error ? e.message : String(e) });
      }
    }
    // Only advance past the remote changes once every path has been reconciled; otherwise the next
    // pass sees them again. Reconciling is idempotent, so replaying is harmless.
    if (clean) this.state.lastSeq = seq;
    return this.result;
  }

  private async reconcile(path: string, loc: string | null, rem: string | null, stat: LocalFile | undefined, depth: number): Promise<void> {
    if (depth > 3) throw new Error("too many retries (server keeps changing)");
    const base = this.state.files[path]?.hash ?? null;

    if (loc === rem) return this.setState(path, loc, stat);

    if (loc === base) {
      await this.applyRemote(path, loc, rem);
      this.result.pulled.push(path);
      return;
    }

    if (rem === base || rem === null) {
      // Only local changed (or the server deleted a file we've since edited: re-create it).
      const data = loc === null ? null : await this.readExpect(path, loc);
      const r = await this.push(path, rem, loc, data);
      if (r.ok) {
        this.setState(path, loc, stat);
        this.result.pushed.push(path);
        return;
      }
      return this.reconcile(path, loc, r.current, stat, depth + 1);
    }

    // Both changed, to different things.
    if (loc === null) {
      // Deleted here, edited elsewhere: keep the edit.
      await this.applyRemote(path, null, rem);
      this.result.pulled.push(path);
      return;
    }

    const localData = await this.readExpect(path, loc);
    const remoteData = await this.getBlob(rem);

    if (!isText(path)) {
      const copy = conflictPath(path);
      if (!(await this.local.write(copy, localData, null))) throw new Deferred();
      await this.applyRemote(path, loc, rem);
      this.result.conflicts.push(path);
      return;
    }

    const baseText = base ? dec.decode(await this.getBlob(base)) : "";
    const m = merge3(dec.decode(localData), baseText, dec.decode(remoteData));
    const merged = toBuffer(m.text);
    const mergedHash = await sha256(merged);
    if (mergedHash !== loc && !(await this.local.write(path, merged, localData))) throw new Deferred();
    (m.conflict ? this.result.conflicts : this.result.merged).push(path);

    // The merge includes everything in `rem`, so `rem` is now the agreed base.
    this.state.files[path] = { hash: rem, mtime: -1, size: -1 };
    const r = await this.push(path, rem, mergedHash, merged);
    if (r.ok) return this.setState(path, mergedHash, await this.local.stat(path) ?? undefined);
    return this.reconcile(path, mergedHash, r.current, undefined, depth + 1);
  }

  private async readExpect(path: string, hash: string): Promise<ArrayBuffer> {
    const data = await this.local.read(path);
    if (!data || (await sha256(data)) !== hash) throw new Deferred();
    return data;
  }

  private async applyRemote(path: string, loc: string | null, rem: string | null): Promise<void> {
    const current = loc === null ? null : await this.readExpect(path, loc);
    if (rem === null) {
      if (current && !(await this.local.remove(path, current))) throw new Deferred();
      this.setState(path, null);
      return;
    }
    const data = await this.getBlob(rem);
    if (!(await this.local.write(path, data, current))) throw new Deferred();
    this.setState(path, rem, (await this.local.stat(path)) ?? undefined);
  }

  private setState(path: string, hash: string | null, stat?: { mtime: number; size: number }): void {
    if (hash === null) delete this.state.files[path];
    else this.state.files[path] = { hash, mtime: stat?.mtime ?? -1, size: stat?.size ?? -1 };
  }

  private async getBlob(hash: string): Promise<ArrayBuffer> {
    const res = await this.http("GET", `/blob/${hash}`);
    if (res.status !== 200) throw new Error(`get blob ${hash.slice(0, 8)}: HTTP ${res.status}`);
    if ((await sha256(res.arrayBuffer)) !== hash) throw new Error(`blob ${hash.slice(0, 8)} corrupted in transit`);
    return res.arrayBuffer;
  }

  private async push(
    path: string,
    base: string | null,
    hash: string | null,
    data: ArrayBuffer | null,
  ): Promise<{ ok: true } | { ok: false; current: string | null }> {
    if (hash !== null && data) {
      const up = await this.http("PUT", `/blob/${hash}`, data);
      if (up.status !== 200) throw new Error(`upload: HTTP ${up.status} ${JSON.stringify(up.json)}`);
    }
    const res = await this.http("POST", "/commit", JSON.stringify({ path, base, hash }));
    if (res.status === 200) return { ok: true };
    if (res.status === 409) return { ok: false, current: (res.json as { current: string | null }).current };
    throw new Error(`commit: HTTP ${res.status} ${JSON.stringify(res.json)}`);
  }
}

export { toBuffer };
