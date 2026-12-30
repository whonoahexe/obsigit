// Two simulated devices syncing through a real Worker. Starts `wrangler dev` from ../server with an
// empty database, unless SYNC_URL (and SYNC_TOKEN) point at a server that is already running.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Http,
  type Local,
  type LocalFile,
  MAX_FILE_BYTES,
  type SyncState,
  SyncEngine,
  fetchChanges,
  toBuffer,
} from "../src/engine.ts";
import { merge3 } from "../src/merge.ts";

const URL_ = process.env.SYNC_URL ?? "http://localhost:8789";
const TOKEN = process.env.SYNC_TOKEN ?? "test-token";
const dec = new TextDecoder();

let server: ChildProcess | undefined;
let dbDir: string | undefined;

before(async () => {
  if (process.env.SYNC_URL) return;
  dbDir = mkdtempSync(join(tmpdir(), "obsigit-test-"));
  const cwd = join(import.meta.dirname, "../../server");
  server = spawn(
    join(cwd, "node_modules/.bin/wrangler"),
    ["dev", "--port", "8789", "--persist-to", dbDir, "--var", `SYNC_TOKEN:${TOKEN}`],
    { cwd, stdio: "ignore" },
  );
  server.on("error", () => {});
  for (let i = 0; i < 120; i++) {
    if (server.exitCode !== null) break;
    if (await fetch(URL_).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("the test server did not start; run `npm ci` in server/ and check that port 8789 is free");
});

after(async () => {
  if (server && server.exitCode === null) {
    const exited = new Promise((r) => server!.once("exit", r));
    server.kill();
    await exited;
  }
  if (dbDir) rmSync(dbDir, { recursive: true, force: true });
});

const http: Http = async (method, path, body) => {
  const res = await fetch(URL_ + path, {
    method,
    body,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "content-type": typeof body === "string" ? "application/json" : "application/octet-stream",
    },
  });
  const buf = await res.arrayBuffer();
  let json: unknown = null;
  try {
    json = JSON.parse(dec.decode(buf));
  } catch {}
  return { status: res.status, json, arrayBuffer: buf };
};

class MemLocal implements Local {
  files = new Map<string, { data: ArrayBuffer; mtime: number }>();
  clock = 1;
  /** Simulates the user typing between the engine's read and write. */
  onBeforeWrite: ((path: string) => void) | null = null;

  set(path: string, text: string) {
    this.files.set(path, { data: toBuffer(text), mtime: this.clock++ });
  }
  get(path: string) {
    const f = this.files.get(path);
    return f ? dec.decode(f.data) : undefined;
  }
  async list(): Promise<LocalFile[]> {
    return [...this.files].map(([path, f]) => ({ path, mtime: f.mtime, size: f.data.byteLength }));
  }
  async read(path: string) {
    return this.files.get(path)?.data ?? null;
  }
  async stat(path: string) {
    const f = this.files.get(path);
    return f ? { mtime: f.mtime, size: f.data.byteLength } : null;
  }
  async write(path: string, data: ArrayBuffer, expect: ArrayBuffer | null) {
    this.onBeforeWrite?.(path);
    const cur = this.files.get(path)?.data ?? null;
    if ((cur === null) !== (expect === null)) return false;
    if (cur && expect && dec.decode(cur) !== dec.decode(expect)) return false;
    this.files.set(path, { data, mtime: this.clock++ });
    return true;
  }
  async remove(path: string, expect: ArrayBuffer) {
    const cur = this.files.get(path)?.data;
    if (cur && dec.decode(cur) !== dec.decode(expect)) return false;
    this.files.delete(path);
    return true;
  }
}

class Device {
  local = new MemLocal();
  state: SyncState = { lastSeq: 0, files: {} };
  vault: string | undefined;
  constructor(vault?: string) {
    this.vault = vault;
  }
  sync() {
    return new SyncEngine(this.local, http, this.state, this.vault).sync();
  }
}

const ns = () => `t${Date.now()}${Math.random().toString(36).slice(2, 6)}`;

test("merge3: edits to different lines combine", () => {
  const base = "a\nb\nc\n";
  assert.deepEqual(merge3("A\nb\nc\n", base, "a\nb\nC\n"), { text: "A\nb\nC\n", conflict: false });
});

test("merge3: both appending keeps both, no markers", () => {
  const r = merge3("a\nmine\n", "a\n", "a\ntheirs\n");
  assert.equal(r.conflict, false);
  assert.equal(r.text, "a\nmine\ntheirs\n");
});

test("merge3: same line changed differently gets inline markers", () => {
  const r = merge3("x = 1\n", "x = 0\n", "x = 2\n");
  assert.equal(r.conflict, true);
  assert.match(r.text, /<<<<<<< this device\nx = 1\n=======\nx = 2\n>>>>>>> other device/);
});

test("merge3 without a base: shared lines appear once, only differing lines get markers", () => {
  assert.deepEqual(merge3("# T\na\nb\n", null, "# T\na\nb\nc\n"), { text: "# T\na\nb\nc\n", conflict: false });
  assert.deepEqual(merge3("# T\nmine\nz\n", null, "# T\ntheirs\nz\n"), {
    text: "# T\n<<<<<<< this device\nmine\n=======\ntheirs\n>>>>>>> other device\nz\n",
    conflict: true,
  });
});

test("new files and edits reach the other device", async () => {
  const p = ns();
  const mac = new Device();
  const phone = new Device();
  mac.local.set(`${p}/Note.md`, "hello\n");
  mac.local.set(`${p}/img.png`, "\x89PNG binary");
  await mac.sync();
  await phone.sync();
  assert.equal(phone.local.get(`${p}/Note.md`), "hello\n");
  assert.equal(phone.local.get(`${p}/img.png`), "\x89PNG binary");

  phone.local.set(`${p}/Note.md`, "hello\nfrom phone\n");
  await phone.sync();
  const r = await mac.sync();
  assert.ok(r.pulled.includes(`${p}/Note.md`));
  assert.equal(mac.local.get(`${p}/Note.md`), "hello\nfrom phone\n");

  // Nothing left to do on either side.
  for (const d of [mac, phone]) {
    const again = await d.sync();
    assert.deepEqual([again.pushed, again.pulled, again.errors], [[], [], []]);
  }
});

test("offline edits on both devices merge without a conflict copy", async () => {
  const p = ns();
  const mac = new Device();
  const phone = new Device();
  mac.local.set(`${p}/Project.md`, "- one\n- two\n- three\n");
  await mac.sync();
  await phone.sync();

  mac.local.set(`${p}/Project.md`, "- ONE\n- two\n- three\n- organizer bullet\n");
  phone.local.set(`${p}/Project.md`, "- one\n- two\n- three\n- phone bullet\n");
  await mac.sync();
  const r = await phone.sync();
  assert.deepEqual(r.merged, [`${p}/Project.md`]);
  await mac.sync();

  const want = "- ONE\n- two\n- three\n- phone bullet\n- organizer bullet\n";
  assert.equal(phone.local.get(`${p}/Project.md`), want);
  assert.equal(mac.local.get(`${p}/Project.md`), want);
  assert.equal([...phone.local.files.keys()].filter((k) => k.startsWith(`${p}/`) && k.includes("conflict")).length, 0);
});

test("same line edited on both: inline markers, still converges", async () => {
  const p = ns();
  const a = new Device();
  const b = new Device();
  a.local.set(`${p}/n.md`, "status: draft\n");
  await a.sync();
  await b.sync();
  a.local.set(`${p}/n.md`, "status: done\n");
  b.local.set(`${p}/n.md`, "status: blocked\n");
  await a.sync();
  const r = await b.sync();
  assert.deepEqual(r.conflicts, [`${p}/n.md`]);
  await a.sync();
  assert.equal(a.local.get(`${p}/n.md`), b.local.get(`${p}/n.md`));
  assert.match(a.local.get(`${p}/n.md`)!, /status: blocked\n=======\nstatus: done/);
});

test("deletes propagate; delete vs edit keeps the edit", async () => {
  const p = ns();
  const a = new Device();
  const b = new Device();
  a.local.set(`${p}/gone.md`, "x\n");
  a.local.set(`${p}/kept.md`, "y\n");
  await a.sync();
  await b.sync();

  a.local.files.delete(`${p}/gone.md`);
  await a.sync();
  await b.sync();
  assert.equal(b.local.get(`${p}/gone.md`), undefined);

  a.local.files.delete(`${p}/kept.md`);
  b.local.set(`${p}/kept.md`, "y\nedited\n");
  await a.sync();
  await b.sync();
  await a.sync();
  assert.equal(a.local.get(`${p}/kept.md`), "y\nedited\n");
  assert.equal(b.local.get(`${p}/kept.md`), "y\nedited\n");
});

test("binary edited on both: remote wins at the path, local kept as a copy", async () => {
  const p = ns();
  const a = new Device();
  const b = new Device();
  a.local.set(`${p}/pic.png`, "v1");
  await a.sync();
  await b.sync();
  a.local.set(`${p}/pic.png`, "from a");
  b.local.set(`${p}/pic.png`, "from b");
  await a.sync();
  const r = await b.sync();
  assert.deepEqual(r.conflicts, [`${p}/pic.png`]);
  assert.equal(b.local.get(`${p}/pic.png`), "from a");
  const copy = [...b.local.files.keys()].find((k) => k.startsWith(`${p}/pic (conflict `));
  assert.ok(copy && copy.endsWith(".png"));
  assert.equal(b.local.get(copy!), "from b");
  await b.sync();
  await a.sync();
  assert.equal(a.local.get(copy!), "from b");
});

test("typing during a pull is never overwritten; retried next pass", async () => {
  const p = ns();
  const a = new Device();
  const b = new Device();
  a.local.set(`${p}/live.md`, "start\n");
  await a.sync();
  await b.sync();

  a.local.set(`${p}/live.md`, "start\nfrom a\n");
  await a.sync();
  b.local.onBeforeWrite = (path) => {
    if (path === `${p}/live.md`) b.local.set(path, "start\ntyping on b\n");
    b.local.onBeforeWrite = null;
  };
  const r = await b.sync();
  assert.deepEqual(r.deferred, [`${p}/live.md`]);
  assert.equal(b.local.get(`${p}/live.md`), "start\ntyping on b\n");

  await b.sync();
  await a.sync();
  assert.equal(b.local.get(`${p}/live.md`), "start\ntyping on b\nfrom a\n");
  assert.equal(a.local.get(`${p}/live.md`), b.local.get(`${p}/live.md`));
});

test("server rejects bad tokens, bad paths and wrong hashes", async () => {
  const bad = await fetch(`${URL_}/changes`, { headers: { Authorization: "Bearer nope" } });
  assert.equal(bad.status, 401);
  const r1 = await http("POST", "/commit", JSON.stringify({ path: "../etc/passwd", base: null, hash: null }));
  assert.equal(r1.status, 400);
  const r2 = await http("PUT", `/blob/${"0".repeat(64)}`, toBuffer("not that"));
  assert.equal(r2.status, 400);
  const r3 = await http("POST", "/commit", JSON.stringify({ path: "x.md", base: null, hash: "a".repeat(64) }));
  assert.equal(r3.status, 400); // blob was never uploaded
});

test("attachments larger than one storage chunk round-trip intact", async () => {
  const p = ns();
  const a = new Device();
  const b = new Device();
  const big = new Uint8Array(2_500_000);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) & 0xff;
  a.local.files.set(`${p}/big.jpg`, { data: big.buffer, mtime: 1 });
  await a.sync();
  await b.sync();
  const got = new Uint8Array(b.local.files.get(`${p}/big.jpg`)!.data);
  assert.equal(got.length, big.length);
  assert.ok(got.every((v, i) => v === big[i]));
});

test("vault names keep vaults apart", async () => {
  const work = new Device(`${ns()}-work`);
  const home = new Device(`${ns()}-häuslich & co`);
  work.local.set("Note.md", "work\n");
  home.local.set("Note.md", "home\n");
  await work.sync();
  await home.sync();
  await work.sync();
  assert.equal(work.local.get("Note.md"), "work\n");
  assert.equal(home.local.get("Note.md"), "home\n");

  const second = new Device(home.vault);
  await second.sync();
  assert.deepEqual([...second.local.files.keys()], ["Note.md"]);
  assert.equal(second.local.get("Note.md"), "home\n");
});

test("a synced device pointed at an empty vault uploads everything and deletes nothing", async () => {
  const d = new Device(ns());
  d.local.set("a.md", "a\n");
  d.local.set("b.md", "b\n");
  await d.sync();

  d.vault = ns();
  const r = await d.sync();
  assert.deepEqual(r.pushed, ["a.md", "b.md"]);
  assert.equal(d.local.files.size, 2);

  const other = new Device(d.vault);
  await other.sync();
  assert.equal(other.local.get("a.md"), "a\n");
});

test("files over the size limit are skipped, and growing past it is not a delete", async () => {
  const a = new Device(ns());
  const b = new Device(a.vault);
  a.local.set("clip.mp4", "small");
  await a.sync();
  await b.sync();

  a.local.files.set("clip.mp4", { data: new ArrayBuffer(MAX_FILE_BYTES + 1), mtime: 99 });
  const r = await a.sync();
  assert.deepEqual([r.tooLarge, r.pushed, r.errors], [["clip.mp4"], [], []]);
  await b.sync();
  assert.equal(b.local.get("clip.mp4"), "small");
});

test("a file at the size limit still syncs", async () => {
  const a = new Device(ns());
  const b = new Device(a.vault);
  a.local.files.set("max.mp4", { data: new ArrayBuffer(MAX_FILE_BYTES), mtime: 1 });
  const r = await a.sync();
  assert.deepEqual(r.errors, []);
  await b.sync();
  assert.equal(b.local.files.get("max.mp4")?.data.byteLength, MAX_FILE_BYTES);
});

test("servers without vault names are refused for anything but the default vault", async () => {
  const old: Http = async () => ({ status: 200, json: { seq: 0, changes: [] }, arrayBuffer: new ArrayBuffer(0) });
  await fetchChanges(old, "vault", 0);
  await assert.rejects(fetchChanges(old, "work", 0), /too old/);
});
