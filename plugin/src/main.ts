import { App, Notice, Plugin, PluginSettingTab, Setting, TFile, TFolder, debounce, normalizePath, requestUrl } from "obsidian";
import { type Http, type Local, type LocalFile, type SyncResult, type SyncState, SyncEngine, isText } from "./engine.ts";

interface Settings {
  serverUrl: string;
  token: string;
  intervalSeconds: number;
}

interface Data {
  settings: Settings;
  state: SyncState;
}

const DEFAULTS: Settings = { serverUrl: "", token: "", intervalSeconds: 30 };

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { ignoreBOM: true });

function sameBytes(a: ArrayBuffer, b: ArrayBuffer): boolean {
  if (a.byteLength !== b.byteLength) return false;
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

class VaultLocal implements Local {
  app: App;
  constructor(app: App) {
    this.app = app;
  }

  private file(path: string): TFile | null {
    const f = this.app.vault.getAbstractFileByPath(normalizePath(path));
    return f instanceof TFile ? f : null;
  }

  async list(): Promise<LocalFile[]> {
    return this.app.vault.getFiles().map((f) => ({ path: f.path, mtime: f.stat.mtime, size: f.stat.size }));
  }

  async read(path: string): Promise<ArrayBuffer | null> {
    const f = this.file(path);
    return f ? this.app.vault.readBinary(f) : null;
  }

  async stat(path: string): Promise<{ mtime: number; size: number } | null> {
    const f = this.file(path);
    return f ? { mtime: f.stat.mtime, size: f.stat.size } : null;
  }

  private async ensureFolder(path: string): Promise<void> {
    const parts = path.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      const existing = this.app.vault.getAbstractFileByPath(dir);
      if (!existing) await this.app.vault.createFolder(dir);
      else if (!(existing instanceof TFolder)) throw new Error(`${dir} is a file, expected a folder`);
    }
  }

  async write(path: string, data: ArrayBuffer, expect: ArrayBuffer | null): Promise<boolean> {
    path = normalizePath(path);
    const f = this.file(path);
    if (!f) {
      if (expect !== null || this.app.vault.getAbstractFileByPath(path)) return false;
      await this.ensureFolder(path);
      await this.app.vault.createBinary(path, data);
      return true;
    }
    if (expect === null) return false;
    if (isText(path)) {
      // vault.process is atomic with respect to the editor: the check and the write can't be split
      // by a keystroke, so text you're typing is never overwritten.
      const want = dec.decode(expect);
      const next = dec.decode(data);
      let ok = false;
      await this.app.vault.process(f, (cur) => {
        ok = cur === want;
        return ok ? next : cur;
      });
      return ok;
    }
    if (!sameBytes(await this.app.vault.readBinary(f), expect)) return false;
    await this.app.vault.modifyBinary(f, data);
    return true;
  }

  async remove(path: string, expect: ArrayBuffer): Promise<boolean> {
    const f = this.file(path);
    if (!f) return true;
    if (!sameBytes(await this.app.vault.readBinary(f), expect)) return false;
    // Into the vault's .trash folder rather than gone for good.
    await this.app.vault.trash(f, false);
    return true;
  }
}

export default class ObsigitPlugin extends Plugin {
  data!: Data;
  status!: HTMLElement;
  running = false;
  again = false;
  lastError = "";
  timer: number | null = null;

  async onload() {
    const saved = (await this.loadData()) as Partial<Data> | null;
    this.data = {
      settings: { ...DEFAULTS, ...saved?.settings },
      state: saved?.state ?? { lastSeq: 0, files: {} },
    };

    this.status = this.addStatusBarItem();
    this.status.addClass("mod-clickable");
    this.status.onClickEvent(() => this.syncNow());
    this.setStatus("idle");

    this.addSettingTab(new SettingsTab(this.app, this));
    this.addCommand({ id: "sync-now", name: "Sync now", callback: () => this.syncNow() });

    this.app.workspace.onLayoutReady(() => {
      const soon = debounce(() => this.syncNow(), 3000, true);
      this.registerEvent(this.app.vault.on("modify", soon));
      this.registerEvent(this.app.vault.on("create", soon));
      this.registerEvent(this.app.vault.on("delete", soon));
      this.registerEvent(this.app.vault.on("rename", soon));
      this.registerDomEvent(document, "visibilitychange", () => {
        if (document.visibilityState === "visible") this.syncNow();
      });
      this.resetInterval();
      this.syncNow();
    });
  }

  resetInterval() {
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = this.registerInterval(
      window.setInterval(() => this.syncNow(), Math.max(10, this.data.settings.intervalSeconds) * 1000),
    );
  }

  setStatus(text: string, tooltip = "") {
    this.status.setText(`Sync: ${text}`);
    this.status.setAttribute("aria-label", tooltip || "Click to sync now");
  }

  http(): Http {
    const { serverUrl, token } = this.data.settings;
    const root = serverUrl.replace(/\/+$/, "");
    return async (method, path, body) => {
      const res = await requestUrl({
        url: root + path,
        method,
        body,
        headers: { Authorization: `Bearer ${token}` },
        contentType: typeof body === "string" ? "application/json" : "application/octet-stream",
        throw: false,
      });
      let json: unknown = null;
      try {
        json = res.json;
      } catch {
        // binary body
      }
      return { status: res.status, json, arrayBuffer: res.arrayBuffer };
    };
  }

  async syncNow(): Promise<void> {
    const { serverUrl, token } = this.data.settings;
    if (!serverUrl || !token) {
      this.setStatus("not set up", "Set the server URL and token in Settings → Obsigit");
      return;
    }
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    this.setStatus("syncing…");
    try {
      do {
        this.again = false;
        const engine = new SyncEngine(new VaultLocal(this.app), this.http(), this.data.state);
        let result: SyncResult;
        try {
          result = await engine.sync();
        } finally {
          await this.saveData(this.data);
        }
        this.report(result);
      } while (this.again);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.setStatus("offline ⚠", msg);
      if (msg !== this.lastError) console.warn("obsigit:", msg);
      this.lastError = msg;
    } finally {
      this.running = false;
    }
  }

  report(r: SyncResult) {
    const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    if (r.conflicts.length) {
      new Notice(
        `Obsigit: both devices changed the same lines in ${r.conflicts.join(", ")}. ` +
          `Look for <<<<<<< markers (or a "(conflict …)" copy for attachments).`,
        15000,
      );
    }
    if (r.errors.length) {
      const msg = r.errors.map((e) => `${e.path}: ${e.error}`).join("\n");
      this.setStatus("error ⚠", msg);
      if (msg !== this.lastError) new Notice(`Obsigit failed for:\n${msg}`, 10000);
      this.lastError = msg;
      return;
    }
    this.lastError = "";
    const n = r.pushed.length + r.pulled.length + r.merged.length;
    this.setStatus(r.deferred.length ? `${time} (busy, retrying)` : `✓ ${time}`, n ? `${n} file(s) synced at ${time}` : `Up to date as of ${time}`);
    if (r.deferred.length) window.setTimeout(() => this.syncNow(), 5000);
  }
}

class SettingsTab extends PluginSettingTab {
  plugin: ObsigitPlugin;
  constructor(app: App, plugin: ObsigitPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    const s = this.plugin.data.settings;
    const save = () => this.plugin.saveData(this.plugin.data);
    containerEl.empty();

    new Setting(containerEl)
      .setName("Server URL")
      .setDesc("Your Obsigit Worker, e.g. https://vault-sync.<you>.workers.dev")
      .addText((t) =>
        t.setValue(s.serverUrl).onChange(async (v) => {
          s.serverUrl = v.trim();
          await save();
        }),
      );

    new Setting(containerEl)
      .setName("Token")
      .setDesc("The SYNC_TOKEN secret set on the Worker.")
      .addText((t) => {
        t.inputEl.type = "password";
        t.setValue(s.token).onChange(async (v) => {
          s.token = v.trim();
          await save();
        });
      });

    new Setting(containerEl)
      .setName("Sync every (seconds)")
      .setDesc("Also syncs a few seconds after you stop editing, and when the app comes back to the foreground.")
      .addText((t) =>
        t.setValue(String(s.intervalSeconds)).onChange(async (v) => {
          const n = Number(v);
          if (Number.isFinite(n) && n >= 10) {
            s.intervalSeconds = n;
            await save();
            this.plugin.resetInterval();
          }
        }),
      );

    new Setting(containerEl)
      .setName("Sync now")
      .setDesc(`Tracking ${Object.keys(this.plugin.data.state.files).length} files, server change #${this.plugin.data.state.lastSeq}.`)
      .addButton((b) => b.setButtonText("Sync now").onClick(() => this.plugin.syncNow()));
  }
}
