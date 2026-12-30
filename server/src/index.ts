import { DurableObject } from "cloudflare:workers";

// Obsigit server.
//
// Each vault name gets its own Durable Object, which holds the whole vault:
//   meta:   a random id for this copy of the vault, so clients notice when they are pointed at another one
//   files:  path -> current content hash (NULL = deleted), plus a global change sequence number
//   blobs:  content-addressed file contents (sha256), split into chunks under SQLite's 2 MB value limit
//
// Clients pull changes since their last seen sequence number and push with a compare-and-set
// commit ("path was at hash X, make it Y"). A stale base gets 409 + the current hash, and the
// client three-way merges and retries. Old blobs are kept, so every past version of a note stays
// fetchable by hash; that is what lets clients merge against the common ancestor.

export interface Env {
  VAULT: DurableObjectNamespace<Vault>;
  SYNC_TOKEN: string;
}

const CHUNK = 1_000_000;
// Calls to a Durable Object are capped at 32 MiB. The plugin skips larger files (MAX_FILE_BYTES there).
const MAX_BLOB = 32_000_000;
const DEFAULT_VAULT = "vault";
// The value in .dev.vars.example. It is public, so a Worker deployed with it must not accept it.
const PLACEHOLDER_TOKEN = "replace-with-a-long-random-string";
const HASH_RE = /^[0-9a-f]{64}$/;

export class Vault extends DurableObject<Env> {
  sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, hash TEXT, seq INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS files_seq ON files (seq);
      CREATE TABLE IF NOT EXISTS blobs (hash TEXT PRIMARY KEY, size INTEGER NOT NULL, nchunks INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS chunks (hash TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (hash, idx));
    `);
    if (!this.id()) this.sql.exec("INSERT INTO meta (key, value) VALUES ('id', ?)", crypto.randomUUID());
  }

  id(): string | undefined {
    return this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'id'").toArray()[0]?.value;
  }

  head(): number {
    return this.sql.exec<{ s: number | null }>("SELECT MAX(seq) AS s FROM files").one().s ?? 0;
  }

  changes(since: number): { id: string; seq: number; changes: { path: string; hash: string | null; seq: number }[] } {
    const changes = this.sql
      .exec<{ path: string; hash: string | null; seq: number }>(
        "SELECT path, hash, seq FROM files WHERE seq > ? ORDER BY seq",
        since,
      )
      .toArray();
    return { id: this.id()!, seq: this.head(), changes };
  }

  hasBlob(hash: string): boolean {
    return this.sql.exec("SELECT 1 FROM blobs WHERE hash = ?", hash).toArray().length > 0;
  }

  putBlob(hash: string, data: ArrayBuffer): void {
    if (this.hasBlob(hash)) return;
    const bytes = new Uint8Array(data);
    const n = Math.max(1, Math.ceil(bytes.length / CHUNK));
    this.ctx.storage.transactionSync(() => {
      for (let i = 0; i < n; i++) {
        this.sql.exec(
          "INSERT INTO chunks (hash, idx, data) VALUES (?, ?, ?)",
          hash,
          i,
          bytes.slice(i * CHUNK, (i + 1) * CHUNK),
        );
      }
      this.sql.exec("INSERT INTO blobs (hash, size, nchunks) VALUES (?, ?, ?)", hash, bytes.length, n);
    });
  }

  getBlob(hash: string): ArrayBuffer | null {
    const meta = this.sql.exec<{ size: number }>("SELECT size FROM blobs WHERE hash = ?", hash).toArray()[0];
    if (!meta) return null;
    const out = new Uint8Array(meta.size);
    let off = 0;
    for (const row of this.sql.exec<{ data: ArrayBuffer }>(
      "SELECT data FROM chunks WHERE hash = ? ORDER BY idx",
      hash,
    )) {
      const part = new Uint8Array(row.data);
      out.set(part, off);
      off += part.length;
    }
    return out.buffer;
  }

  // Compare-and-set: only succeeds if the path's current hash equals `base` (null = absent/deleted).
  commit(
    path: string,
    base: string | null,
    hash: string | null,
  ): { ok: true; seq: number } | { ok: false; current: string | null; error?: string } {
    const row = this.sql.exec<{ hash: string | null }>("SELECT hash FROM files WHERE path = ?", path).toArray()[0];
    const current = row ? row.hash : null;
    if (current !== base) return { ok: false, current };
    if (hash !== null && !this.hasBlob(hash)) return { ok: false, current, error: "blob missing" };
    if (current === hash) return { ok: true, seq: this.head() };
    const seq = this.head() + 1;
    this.sql.exec(
      "INSERT INTO files (path, hash, seq) VALUES (?, ?, ?) ON CONFLICT (path) DO UPDATE SET hash = excluded.hash, seq = excluded.seq",
      path,
      hash,
      seq,
    );
    return { ok: true, seq };
  }
}

async function sha256(data: ArrayBuffer): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const configured = (env: Env) => !!env.SYNC_TOKEN && env.SYNC_TOKEN !== PLACEHOLDER_TOKEN;

function authorized(req: Request, env: Env): boolean {
  if (!configured(env)) return false;
  const got = new TextEncoder().encode(req.headers.get("Authorization") ?? "");
  const want = new TextEncoder().encode(`Bearer ${env.SYNC_TOKEN}`);
  if (got.byteLength !== want.byteLength) return false;
  return crypto.subtle.timingSafeEqual(got, want);
}

function validPath(p: unknown): p is string {
  return (
    typeof p === "string" &&
    p.length > 0 &&
    p.length <= 1024 &&
    !p.startsWith("/") &&
    !p.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
  );
}

function validVault(name: string): boolean {
  return name.length > 0 && name.length <= 100 && name === name.trim();
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    // The only page without a token, so you can open the URL after deploying and see that it works.
    if (req.method === "GET" && url.pathname === "/") {
      return new Response(
        configured(env)
          ? `Obsigit server is running.\n\nServer URL for the plugin settings: ${url.origin}\n`
          : "Obsigit server is running, but SYNC_TOKEN is not set.\n\nAdd a SYNC_TOKEN secret to this Worker, then reload.\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    if (!authorized(req, env)) return json({ error: "unauthorized" }, 401);

    const name = url.searchParams.get("vault") ?? DEFAULT_VAULT;
    if (!validVault(name)) return json({ error: "bad vault name" }, 400);
    const vault = env.VAULT.get(env.VAULT.idFromName(name));

    if (req.method === "GET" && url.pathname === "/changes") {
      const since = Number(url.searchParams.get("since") ?? "0");
      if (!Number.isInteger(since) || since < 0) return json({ error: "bad since" }, 400);
      return json({ vault: name, ...(await vault.changes(since)) });
    }

    const blob = url.pathname.match(/^\/blob\/([0-9a-f]{64})$/);
    if (blob && req.method === "GET") {
      const data = await vault.getBlob(blob[1]);
      return data
        ? new Response(data, { headers: { "content-type": "application/octet-stream" } })
        : json({ error: "not found" }, 404);
    }
    if (blob && req.method === "PUT") {
      const data = await req.arrayBuffer();
      if (data.byteLength > MAX_BLOB) return json({ error: "file too large" }, 413);
      if ((await sha256(data)) !== blob[1]) return json({ error: "hash mismatch" }, 400);
      await vault.putBlob(blob[1], data);
      return json({ ok: true });
    }

    if (req.method === "POST" && url.pathname === "/commit") {
      const body = (await req.json().catch(() => null)) as { path?: unknown; base?: unknown; hash?: unknown } | null;
      const okHash = (h: unknown) => h === null || (typeof h === "string" && HASH_RE.test(h));
      if (!body || !validPath(body.path) || !okHash(body.base) || !okHash(body.hash)) {
        return json({ error: "bad commit" }, 400);
      }
      const res = await vault.commit(body.path, body.base as string | null, body.hash as string | null);
      if (res.ok) return json(res);
      return json(res, res.error ? 400 : 409);
    }

    return json({ error: "not found" }, 404);
  },
} satisfies ExportedHandler<Env>;
