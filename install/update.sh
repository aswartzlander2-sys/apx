#!/bin/sh
# Antiplex updater: brings the apx command AND the installed app to the newest release, in place
# (accounts, chats and posts are kept), restarts the server and shows its status.
#
#   T=$(gh auth token); curl -fsSL -H "Authorization: token $T" https://raw.githubusercontent.com/aswartzlander2-sys/apx/main/install/update.sh | APX_TOKEN=$T sh
#
# Needs a GitHub token that can read the (private) repo: APX_TOKEN, GITHUB_TOKEN / GH_TOKEN, the gh
# CLI's login, or the one the installer saved in ~/.apx/token.
set -eu
REPO="aswartzlander2-sys/apx"
B=$(printf '\033[1m'); D=$(printf '\033[90m'); G=$(printf '\033[92m'); R=$(printf '\033[91m'); N=$(printf '\033[0m')
say() { printf '  %s\n' "$*"; }
ok()  { printf '  %s✔%s %s\n' "$G" "$N" "$*"; }
die() { printf '\n  %s✘ %s%s\n\n' "$R" "$*" "$N" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }
# The Antiplex logo, shaded grey → white (plain when there's no colour terminal)
logo() {
  i=0
  for l in \
'   ██████╗             ██╗     ██╗           ██╗' \
'  ██╔═══██╗ ███████╗ ████████╗ ╚═╝ ███████╗  ██║   ████╗   ███╗ ███╗' \
'  ████████║ ██╔═══██╗╚═██╔═══╝ ██╗ ██╔═══██╗ ██║ ████████╗ ╚██████╔╝' \
'  ██╔═══██║ ██║   ██║  ██║     ██║ ██║   ██║ ██║ ██╔═════╝ ██╔═══██╗' \
'  ██║   ██║ ██║   ██║  ╚█████╗ ██║ ███████╔╝ ██║ ╚███████╗ ██║   ██║' \
'  ╚═╝   ╚═╝ ╚═╝   ╚═╝   ╚════╝ ╚═╝ ██╔════╝  ╚═╝  ╚══════╝ ╚═╝   ╚═╝' \
'                                   ██║' \
'                                   ╚═╝'; do
    if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then v=$((130 + i * 17)); printf '  \033[38;2;%d;%d;%dm%s\033[0m\n' "$v" "$v" "$v" "$l"
    else printf '  %s\n' "$l"; fi
    i=$((i + 1))
  done
}

printf '\n'; logo
printf '  %sapx update · the Antiplex server%s\n\n' "$D" "$N"

token="${APX_TOKEN:-${GITHUB_TOKEN:-${GH_TOKEN:-}}}"
[ -z "$token" ] && [ -r "$HOME/.apx/token" ] && token=$(cat "$HOME/.apx/token")
[ -z "$token" ] && have gh && token=$(gh auth token 2>/dev/null || true)
[ -n "$token" ] || die "A GitHub token is needed (the repo is private). Run: T=\$(gh auth token) and pass APX_TOKEN=\$T."

latest=$(curl -fsSL -H "Authorization: Bearer $token" -H "Accept: application/vnd.github+json" "https://api.github.com/repos/$REPO/releases/latest" \
  | tr -d '\n' | grep -o '"tag_name": *"v[^"]*"' | head -n1 | sed 's/.*"v//; s/"$//') || true
[ -n "$latest" ] || die "Couldn't read the latest release (is the token allowed to read $REPO?)."
say "Newest release: ${B}$latest${N}"

# 1. the apx command
cur=""
have apx && cur=$(apx version 2>/dev/null | awk '{print $2}')
if [ "$cur" != "$latest" ]; then
  say "Updating the apx command ${cur:-(not installed)} → $latest…"
  curl -fsSL -H "Authorization: token $token" "https://raw.githubusercontent.com/$REPO/main/install/install.sh" | GNITO_NO_DEPS=1 APX_TOKEN="$token" sh >/dev/null \
    || die "Couldn't install the new apx command."
  hash -r 2>/dev/null || true
  ok "apx $(apx version | awk '{print $2}')"
else
  ok "apx $cur is current"
fi

# 2. the app (system-wide installs update with administrator rights; the files are unpacked next to
#    the app, so the update never moves files between disks)
state="${XDG_CONFIG_HOME:-$HOME/.config}/antiplex/install.json"
[ -f "$state" ] || die "Antiplex isn't installed for this user yet: run  apx start  to set it up."
if grep -q '"mode": *"admin"' "$state" 2>/dev/null && [ "$(id -u)" != 0 ]; then
  dir=$(sed -n 's/.*"installDir": *"\([^"]*\)".*/\1/p' "$state" | head -n1)
  say "System-wide install at ${dir:-/opt/antiplex}: updating with administrator rights…"
  # give root the same token (through stdin, never on a command line) so it can download the release
  printf '%s\n' "$token" | sudo sh -c 'mkdir -p /root/.apx && umask 077 && cat > /root/.apx/token' || die "sudo was refused."
  sudo env TMPDIR="$(dirname "${dir:-/opt/antiplex}")" GNITO_STATE_FILE="$state" "$(command -v apx)" update
else
  APX_TOKEN="$token" apx update
fi

# 3. done: the status screen
apx status
