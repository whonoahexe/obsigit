# Obsigit

Sync an Obsidian vault between your devices through your own Cloudflare Worker. When two devices
edit the same note, Obsigit merges the edits instead of making a conflict copy.

- **Yours:** notes go to a Worker in your own Cloudflare account, and nowhere else.
- **Merges like git:** edits to different parts of a note combine. Only lines changed two different
  ways get `<<<<<<<` markers, inline in the note.
- **Never overwrites your typing:** if a note changes during a sync, it is retried later.

Used on macOS and Android. iOS, Windows and Linux are untested.

> **Back up your vault before the first sync.** This is a young project.

## Set up

You need a Cloudflare account. The free plan is enough for a typical vault.

### 1. Install the plugin

With [BRAT](https://github.com/TfTHacker/obsidian42-brat), which also handles updates: install BRAT
from Community plugins, choose **Add beta plugin**, and enter `whonoahexe/obsigit`.

Or by hand: download `main.js` and `manifest.json` from the
[latest release](https://github.com/whonoahexe/obsigit/releases/latest) into
`<vault>/.obsidian/plugins/obsigit/`, then enable **Obsigit** under Community plugins.

### 2. Deploy the server

In Obsidian, open **Settings → Obsigit** and click **Generate and copy** next to Token. Then:

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/whonoahexe/obsigit/tree/main/server)

Paste the token when it asks for `SYNC_TOKEN`. The button copies the server code to a repo in your
GitHub or GitLab account and deploys it from there.

<details>
<summary>Or deploy from a terminal</summary>

    git clone https://github.com/whonoahexe/obsigit.git
    cd obsigit/server
    npm ci
    npx wrangler login
    npx wrangler deploy
    npx wrangler secret put SYNC_TOKEN     # paste the token

</details>

Open the Worker's URL (`https://obsigit.<you>.workers.dev`) in a browser. It should say that the
server is running.

### 3. Connect

Enter that URL in **Settings → Obsigit** and click **Connect**.

### 4. Add your other devices

Install the plugin on the other device. On the first one, click **Copy setup link**, send the link to
yourself, and open it on the other device. The link contains your token, so treat it like a password.

If the vault is already on both devices, that's fine: identical files are left alone and the rest are
merged.

### More than one vault

One server can hold several vaults. Give each its own **Vault name** in the settings.

## Good to know

- **Not end-to-end encrypted.** Notes are encrypted in transit, but anyone with your token or access
  to your Cloudflare account can read them.
- **The token is stored unencrypted** in `.obsidian/plugins/obsigit/data.json`. If your vault is in
  git, add that file to `.gitignore`.
- **Old versions are kept on the server for good.** Merging needs them. Deleting a note removes it
  from your devices (into the vault's `.trash` folder) but not its past contents from the server.
- **Files over 32 MB are not synced.** The plugin tells you which ones.
- **Dot-folders are not synced,** including `.obsidian`, so each device keeps its own settings,
  themes and plugins.
- **Free plan limits:** see Cloudflare's
  [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/).
  Past them, syncing fails until they reset or you free up space or upgrade.

## Troubleshooting

| Message | What to do |
| --- | --- |
| the server rejected the token | The token doesn't match `SYNC_TOKEN` on the Worker. Set it again under Settings → Variables and Secrets in the Cloudflare dashboard. |
| this URL is not an Obsigit server | Open the URL in a browser. It should say that the server is running. |
| the server is too old for vault names | Redeploy the server from the latest code. |

## How a sync works

For each file, Obsigit compares the local hash, the server hash and the "base" (the hash both agreed
on at the last sync):

- **Only the local file changed:** upload it, unless the server's copy moved on in the meantime.
- **Only the server's copy changed:** write it locally.
- **Both changed, text:** three-way merge against the base. Lines both sides added at the same spot
  are all kept.
- **Both changed, attachment:** keep the server's version and save the local one as
  `name (conflict <date time>).ext`.
- **Deleted on one side, edited on the other:** the edit wins.

Without a base, as on a first sync, matching lines are kept once and lines that differ get markers.

## Development

- `server/`: the Worker, with one SQLite Durable Object per vault.
- `plugin/`: the Obsidian plugin. `src/engine.ts` is the sync algorithm, `src/merge.ts` the merge,
  `src/main.ts` the Obsidian side.

You need Node 24 or later.

    cd server && npm ci
    cd ../plugin && npm ci
    npm run build     # dist/ is then a complete plugin folder
    npm test          # simulated devices against a local server

To release, set `version` in `manifest.json`, commit, then push a tag with exactly that version
(`0.2.0`, not `v0.2.0`).

## License

[MIT](LICENSE)
