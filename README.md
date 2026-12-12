<div align="center">

<img src="web/assets/img/antiplex-wordmark.svg" alt="Antiplex" width="420">

**Chat, social and your own workspace — self-hosted, in one app.**

`apx` (the server) · `apxc` (the terminal client, [separate repo](https://github.com/aswartzlander2-sys/apxc))

</div>

Antiplex merges three things into one self-hosted server:

- **Social** (Instagram / Facebook / Snapchat style): a feed and Explore with photo, video and text
  posts; likes, comments, replies, saves and shares; **public or private accounts** (private accounts
  approve every follower); followers / following; 24-hour **stories**; disappearing **snaps** with
  streaks; notifications and requests.
  **Following** (one-way) and **friends** (two-way, from chat) are separate: following shows you
  someone's posts and stories; being friends unlocks messages and snaps.
- **Chat** (from NexChat): **Messages** — one inbox for chats and group chats — plus servers with
  channels, roles, invites, voice/video calls and screen sharing, reactions, replies and files.
- **Workspace** (from Indognito): a private isolated browser, a sandboxed terminal and your files,
  inside the app, plus the server admin console.

Everything runs on your machine: accounts, the database (an embedded PostgreSQL — nothing to
install), realtime, and files. Files stay on the server's disk, or go to a **NextDimension**
storage service the Owner links in **Workspace → Server admin → Storage & sign-ups** with an
API key. Every file request is checked by the server (DM files for the DM, private posts for
approved followers, snaps only while they're being viewed, …).

## Install

The repository is private, so the installer needs a GitHub token that can read it (your `gh`
login, or a fine-grained token with *Contents: read* on this repo). It's saved in `~/.apx/token`
so `apx` can update itself.

```sh
T=$(gh auth token); curl -fsSL -H "Authorization: token $T" https://raw.githubusercontent.com/aswartzlander2-sys/apx/main/install/install.sh | APX_TOKEN=$T sh
apx start
```

`apx start` opens the setup wizard the first time, then starts the server. On first visit you
create the **Owner** account. On Linux, apx asks for **sudo once** so its own runtime may open
ports **515** and **915** (for apxc) — the server never runs as root.

### `apx` commands

```
apx start                 Start Antiplex (setup wizard on first run)
apx stop / restart        Stop / restart the server
apx status                Show the web address and status
apx tls --self-signed     Turn on HTTPS
apx logs [-f]             Show / follow the server log
apx update                Install the newest version now (also checked automatically)
apx re-install / uninstall
```

## apxc — Antiplex from a terminal

```
apxc 101.124.185.44              # tries port 515, then 915
apxc 73.110.41.17 -p 43647       # a specific port
```

apxc only connects, signs you in (or creates an account) and relays keys and screen; the whole
app is drawn by the server. Admin accounts can't sign in with apxc, and there are no admin
features in it. The link is encrypted like SSH: a pinned server host key (Ed25519), a fresh
X25519 key exchange per connection and AES-256-GCM. Ports and the door itself are set in the
server config (`"apx": { "ports": [515, 915], "enabled": true }`).

## Architecture

```
 browser ──https──▶ frontend (Node) ──▶ backend (Node, 127.0.0.1)
                    static app, /api /ws /m        accounts, sessions, 2FA, passkeys (SQLite)
                                                   chat + social database (PGlite / PostgreSQL + RLS)
                                                   PostgREST-style API, RPCs, realtime (WebSocket)
                                                   files: local disk or NextDimension
                                                   workspace: terminals (bubblewrap), browser relay
 apxc ──TCP 515/915 (encrypted)──▶ apx terminal door (in the backend): server-side terminal UI
```

## Build from source

Needs Go 1.24+ and Node.js 22+.

```sh
cd server && npm install && node scripts/patch-deps.mjs && cd ..
cd cli && go build -o build/apx -ldflags "-X main.Version=$(cat ../VERSION)" . && cd ..
./cli/build/apx start              # or, for development:
GNITO_CONFIG=./data/config.json node server/src/main.js
scripts/build-release.sh           # release files into dist/v<VERSION>/
```

## License

GNU Affero General Public License v3.0 — see [LICENSE](LICENSE). Third-party notices: [NOTICE.md](NOTICE.md).
