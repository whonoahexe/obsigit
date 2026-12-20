# obsigit

Syncs the Obsidian vault between devices through a Cloudflare Worker, merging edits instead of
making conflict copies.

- `server/` — Worker + one SQLite Durable Object. Holds each path's current content hash and all
  file contents by hash (old versions kept, so clients can merge against the common ancestor).
  Deployed at https://vault-sync.whonoah-exe.workers.dev.
- `plugin/` — the Obsidian plugin (desktop and Android). `src/engine.ts` is the sync algorithm,
  `src/merge.ts` the three-way merge, `src/main.ts` the Obsidian glue.

## How a sync pass works

For each file it compares the local hash, the server hash and the "base" (the hash both agreed on
at the last sync). Only local changed → push (compare-and-set). Only server changed → write
locally. Both changed → text files are three-way merged (additions at the same spot are both kept;
only the same lines changed two ways get `<<<<<<<` markers inline); attachments keep the server
version and save the local one as `name (conflict <date time>).ext`. Writes are skipped and
retried if the file changed while being synced, so typing is never overwritten.

Not synced: anything in dot-folders (`.obsidian`, `.git`, `.organizer`, `.trash`).

## Commands

    cd plugin && npm run build                     # -> plugin/dist/main.js
    cd server && npx wrangler dev --port 8789      # local server (needs server/.dev.vars: SYNC_TOKEN=test-token)
    cd plugin && npm test                          # two simulated devices against the local server
    cd server && npx wrangler deploy               # needs CLOUDFLARE_API_TOKEN

Secrets live in the macOS Keychain, not in this repo:

    security find-generic-password -a "$USER" -s cloudflare-api-token -w
    security find-generic-password -a "$USER" -s vault-sync-token -w     # the plugin's Token setting

Install: copy `plugin/dist/main.js` and `plugin/manifest.json` to
`<vault>/.obsidian/plugins/vault-sync/`, enable "Obsigit", set Server URL and Token.

The plugin id (`vault-sync`) and the Worker name are left over from before the rename to Obsigit.
They stay as they are so existing installs keep their settings and the deployed URL keeps working.
