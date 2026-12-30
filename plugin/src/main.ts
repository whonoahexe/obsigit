import { App, Modal, Notice, Plugin, PluginSettingTab, Setting, TFile, TFolder, debounce, normalizePath, requestUrl } from "obsidian";
import {
  DEFAULT_VAULT,
  type Http,
  type Local,
  type LocalFile,
  type SyncResult,
  type SyncState,
  SyncEngine,
  fetchChanges,
  isText,
} from "./engine.ts";

interface Connection {
  serverUrl: string;
  token: string;
  /** Which vault on the server; one server can hold several. */
  vault: string;
}

interface Settings extends Connection {
  intervalSeconds: number;
}

interface Data {
  settings: Settings;
  state: SyncState;
}

const DEFAULTS: Settings = { serverUrl: "", token: "", vault: DEFAULT_VAULT, intervalSeconds: 30 };

/** obsidian://obsigit?server=…&token=…&vault=… fills in the settings on another device. */
const LINK_ACTION = "obsigit";

const setupLink = (c: Connection) =>
  `obsidian://${LINK_ACTION}?server=${encodeURIComponent(c.serverUrl)}&token=${encodeURIComponent(c.token)}&vault=${encodeURIComponent(c.vault)}`;

function randomToken(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Tidies what was typed or pasted; throws with a readable message if it can't work. */
function cleanConnection(c: Connection): Connection {
  const token = c.token.trim();
  const vault = c.vault.trim().toLowerCase() || DEFAULT_VAULT;
  let serverUrl = c.serverUrl.trim();
  if (!serverUrl) throw new Error("enter the server URL");
  if (!token) throw new Error("enter the token");
  if (vault.length > 100) throw new Error("the vault name is too long");
  if (!/^[a-z]+:\/\//i.test(serverUrl)) serverUrl = `https://${serverUrl}`;
  let url: URL;
  try {
    url = new URL(serverUrl);
  } catch {
    throw new Error("that is not a valid server URL");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new Error("the server URL must start with https://");
  }
  return { serverUrl: (url.origin + url.pathname).replace(/\/+$/, ""), token, vault };
}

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

class ConfirmModal extends Modal {
  private lines: string[];
  private action: string;
  private done: (ok: boolean) => void;
  private ok = false;

  constructor(app: App, title: string, lines: string[], action: string, done: (ok: boolean) => void) {
    super(app);
    this.titleEl.setText(title);
    this.lines = lines;
    this.action = action;
    this.done = done;
  }

  onOpen() {
    for (const text of this.lines) this.contentEl.createEl("p", { text });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) =>
        b
          .setButtonText(this.action)
          .setCta()
          .onClick(() => {
            this.ok = true;
            this.close();
          }),
      );
  }

  onClose() {
    this.done(this.ok);
  }
}

export default class ObsigitPlugin extends Plugin {
  data!: Data;
  status!: HTMLElement;
  /** Last status in words. Mobile has no status bar, so the settings tab shows this. */
  statusText = "";
  onStatus: (() => void) | null = null;
  running = false;
  again = false;
  lastError = "";
  lastTooLarge = "";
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
    this.registerObsidianProtocolHandler(LINK_ACTION, (p) => void this.connectFromLink(p));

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
    this.statusText = tooltip || text;
    this.onStatus?.();
  }

  confirm(title: string, lines: string[], action: string): Promise<boolean> {
    return new Promise((resolve) => new ConfirmModal(this.app, title, lines, action, resolve).open());
  }

  // Any web page can open an obsidian:// link, and connecting uploads the vault, so always ask.
  async connectFromLink(p: Record<string, string>) {
    let c: Connection;
    try {
      c = cleanConnection({ serverUrl: p.server ?? "", token: p.token ?? "", vault: p.vault ?? "" });
    } catch (e) {
      new Notice(`Obsigit setup link: ${e instanceof Error ? e.message : String(e)}`, 10000);
      return;
    }
    const ok = await this.confirm(
      "Connect this vault to Obsigit?",
      [
        `Everything in "${this.app.vault.getName()}" will be uploaded to and kept in sync with:`,
        `${c.serverUrl} (vault "${c.vault}")`,
        "Only continue if this is your own server.",
      ],
      "Connect",
    );
    if (ok) await this.connect(c);
  }

  /** Checks that the connection works, then saves it and starts syncing. Returns whether it did. */
  async connect(input: Connection): Promise<boolean> {
    try {
      const c = cleanConnection(input);
      const { settings, state } = this.data;
      const head = await fetchChanges(this.http(c), c.vault, 0);
      const onServer = head.changes.filter((f) => f.hash !== null).length;
      const here = this.app.vault.getFiles().length;
      const same =
        head.id && state.vaultId
          ? head.id === state.vaultId
          : state.lastSeq > 0 && c.serverUrl === settings.serverUrl && c.vault === settings.vault;

      if (!same && onServer > 0 && here > 0) {
        const ok = await this.confirm(
          "Merge with the vault on the server?",
          [
            `"${c.vault}" on the server already has ${onServer} file(s), and this vault has ${here}. Both will end up with all of them.`,
            "Continue if they are copies of the same vault. If not, cancel and use a different vault name.",
          ],
          "Merge",
        );
        if (!ok) return false;
      }

      // A new object, so a pass still running against the old server can't touch the new state.
      if (!same) this.data.state = { lastSeq: 0, files: {} };
      Object.assign(settings, c);
      await this.saveData(this.data);
      new Notice(
        onServer > 0
          ? `Obsigit: connected to "${c.vault}" (${onServer} file(s) on the server).`
          : `Obsigit: connected. "${c.vault}" is new on the server, uploading this vault.`,
      );
      void this.syncNow();
      return true;
    } catch (e) {
      new Notice(`Obsigit could not connect: ${e instanceof Error ? e.message : String(e)}`, 10000);
      return false;
    }
  }

  http({ serverUrl, token }: Connection): Http {
    return async (method, path, body) => {
      const res = await requestUrl({
        url: serverUrl.replace(/\/+$/, "") + path,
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
    const { settings } = this.data;
    if (!settings.serverUrl || !settings.token) {
      this.setStatus("not set up", "Not connected yet. Set the server URL and token in Settings → Obsigit");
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
        const engine = new SyncEngine(new VaultLocal(this.app), this.http(settings), this.data.state, settings.vault);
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
    const tooLarge = r.tooLarge.join(", ");
    if (tooLarge && tooLarge !== this.lastTooLarge) {
      new Notice(`Obsigit can't sync files over 32 MB, so these stay on this device only: ${tooLarge}`, 15000);
    }
    this.lastTooLarge = tooLarge;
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
    // Applied together by Connect. Saving on every keystroke could sync to a half-typed vault name.
    const draft: Connection = { serverUrl: s.serverUrl, token: s.token, vault: s.vault };
    containerEl.empty();

    new Setting(containerEl)
      .setName("Token")
      .setDesc("The password for your server. Generate one, then paste it as SYNC_TOKEN when you deploy the server.")
      .addText((t) => {
        t.inputEl.type = "password";
        t.setValue(s.token).onChange((v) => (draft.token = v));
        return t;
      })
      .addButton((b) =>
        b.setButtonText("Generate and copy").onClick(async () => {
          if (s.serverUrl) {
            const ok = await this.plugin.confirm(
              "Replace the token?",
              ["You will have to change SYNC_TOKEN on the server too, and reconnect every device."],
              "Generate",
            );
            if (!ok) return;
          }
          draft.token = randomToken();
          if (!s.serverUrl) {
            // Keep it if settings are closed while deploying: Cloudflare never shows a secret again.
            s.token = draft.token;
            await this.plugin.saveData(this.plugin.data);
          }
          containerEl.querySelector<HTMLInputElement>("input[type=password]")!.value = draft.token;
          await navigator.clipboard.writeText(draft.token);
          new Notice("Token copied. Use it as SYNC_TOKEN on the server.");
        }),
      );

    new Setting(containerEl)
      .setName("Server URL")
      .setDesc("Your Obsigit server, e.g. https://obsigit.<you>.workers.dev")
      .addText((t) => t.setValue(s.serverUrl).onChange((v) => (draft.serverUrl = v)));

    new Setting(containerEl)
      .setName("Vault name")
      .setDesc("Use the same name on every device that shares this vault, and a different one for each other vault.")
      .addText((t) => t.setValue(s.vault).onChange((v) => (draft.vault = v)));

    new Setting(containerEl)
      .setName("Connect")
      .setDesc("Checks the settings above, saves them and starts syncing.")
      .addButton((b) =>
        b
          .setButtonText("Connect")
          .setCta()
          .onClick(async () => {
            b.setDisabled(true);
            const ok = await this.plugin.connect(draft);
            b.setDisabled(false);
            if (ok) this.display();
          }),
      );

    if (s.serverUrl && s.token) {
      new Setting(containerEl)
        .setName("Set up another device")
        .setDesc(
          "Install Obsigit there, then open this link on it. The link contains your token, so send it only to yourself.",
        )
        .addButton((b) =>
          b.setButtonText("Copy setup link").onClick(async () => {
            await navigator.clipboard.writeText(setupLink(s));
            new Notice("Setup link copied.");
          }),
        );
    }

    new Setting(containerEl)
      .setName("Sync every (seconds)")
      .setDesc("Also syncs a few seconds after you stop editing, and when the app comes back to the foreground.")
      .addText((t) =>
        t.setValue(String(s.intervalSeconds)).onChange(async (v) => {
          const n = Number(v);
          if (Number.isFinite(n) && n >= 10) {
            s.intervalSeconds = n;
            await this.plugin.saveData(this.plugin.data);
            this.plugin.resetInterval();
          }
        }),
      );

    const sync = new Setting(containerEl)
      .setName("Sync now")
      .addButton((b) => b.setButtonText("Sync now").onClick(() => this.plugin.syncNow()));
    const showStatus = () =>
      sync.setDesc(`Status: ${this.plugin.statusText} (${Object.keys(this.plugin.data.state.files).length} files tracked)`);
    this.plugin.onStatus = showStatus;
    showStatus();
  }

  hide(): void {
    this.plugin.onStatus = null;
    super.hide();
  }
}
