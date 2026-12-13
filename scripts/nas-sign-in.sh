#!/bin/bash
# Sign in to Thuisbezorgd on this Mac and install the credentials on the
# Docker host that runs the OrderFood MCP server.
#
# The sign-in needs Google Chrome on macOS (Thuisbezorgd's bot check wants a
# real browser), but the server can run anywhere: both sides use the same
# ORDERFOOD_KEY, so the credentials file made here opens there.
#
# Run it from a clone of this repository:
#
#   NAS=user@host \
#   DATA=/path/on/host/to/data \
#   SECRETS_TOML=/path/to/secrets.config.toml \
#   bash scripts/nas-sign-in.sh
#
#   NAS           SSH destination of the Docker host. sudo there must not ask
#                 for a password.
#   DATA          Folder on the host that the container mounts at /data.
#   SECRETS_TOML  A TOML file, reachable from this Mac, with a [secrets] table
#                 as its last table (Komodo's secrets file). ORDERFOOD_MCP_KEY
#                 and ORDERFOOD_MCP_TOKEN are read from it, and generated and
#                 appended the first time.
#   CONTAINER     Container to restart afterwards, if it exists.
#                 Default: orderfood-mcp.
#
#   bash scripts/nas-sign-in.sh token   copies the bearer token to the
#                                       clipboard and does nothing else.
#
# No secret is printed. Run it again whenever the sign-in has expired.
set -euo pipefail

: "${SECRETS_TOML:?set SECRETS_TOML}"
CONTAINER="${CONTAINER:-orderfood-mcp}"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
OWNER=10001

secret() {
  sed -n "s/^$1 = '\\(.*\\)'\$/\\1/p" "$SECRETS_TOML" | tail -n 1
}

[ -f "$SECRETS_TOML" ] || { echo "Not found: $SECRETS_TOML"; exit 1; }

if [ "${1:-}" = "token" ]; then
  TOKEN="$(secret ORDERFOOD_MCP_TOKEN)"
  [ -n "$TOKEN" ] || { echo "ORDERFOOD_MCP_TOKEN is not in $SECRETS_TOML"; exit 1; }
  printf '%s' "$TOKEN" | pbcopy
  echo "Bearer token copied to the clipboard (${#TOKEN} characters)."
  exit 0
fi

: "${NAS:?set NAS}"
: "${DATA:?set DATA}"

echo "1/5 Checks"
[ -d "/Applications/Google Chrome.app" ] || { echo "Google Chrome is not installed."; exit 1; }
node -e 'process.exit(typeof WebSocket === "function" ? 0 : 1)' \
  || { echo "Node.js 22 or newer is needed (found $(node -v 2>/dev/null || echo none))."; exit 1; }
ssh -o BatchMode=yes "$NAS" 'sudo -n true' \
  || { echo "Cannot run sudo on $NAS over SSH without a password."; exit 1; }

echo "2/5 Secrets"
KEY="$(secret ORDERFOOD_MCP_KEY)"
TOKEN="$(secret ORDERFOOD_MCP_TOKEN)"
if [ -z "$KEY" ] || [ -z "$TOKEN" ]; then
  if [ -n "$KEY$TOKEN" ]; then
    echo "Only one of ORDERFOOD_MCP_KEY and ORDERFOOD_MCP_TOKEN is in $SECRETS_TOML. Fix that by hand."
    exit 1
  fi
  KEY="$(openssl rand -hex 32)"
  TOKEN="$(openssl rand -hex 32)"
  # Append in place: the file is mounted into a running container by inode.
  [ -z "$(tail -c 1 "$SECRETS_TOML")" ] || printf '\n' >> "$SECRETS_TOML"
  printf "ORDERFOOD_MCP_KEY = '%s'\nORDERFOOD_MCP_TOKEN = '%s'\n" "$KEY" "$TOKEN" >> "$SECRETS_TOML"
  echo "    Added ORDERFOOD_MCP_KEY (${#KEY} characters) and ORDERFOOD_MCP_TOKEN (${#TOKEN} characters)."
else
  echo "    Already there: ORDERFOOD_MCP_KEY (${#KEY} characters), ORDERFOOD_MCP_TOKEN (${#TOKEN} characters)."
fi

echo "3/5 Build (about a minute the first time)"
cd "$REPO"
npx -y pnpm@9 install --frozen-lockfile >/dev/null
npx -y pnpm@9 build >/dev/null

echo "4/5 Sign in: a Chrome window opens. Type the code from Thuisbezorgd's email here."
printf "Thuisbezorgd email: "
read -r EMAIL
CREDS="$HOME/.orderfood/thuisbezorgd.json"
# Start from no file, so a file afterwards is proof of this sign-in.
if [ -e "$CREDS" ]; then mv "$CREDS" "$CREDS.previous"; fi
ORDERFOOD_KEY="$KEY" node "$REPO/packages/mcp-server/dist/setup.js" --platform thuisbezorgd --email "$EMAIL"
[ -s "$CREDS" ] || { echo "The sign-in did not produce $CREDS."; exit 1; }

echo "5/5 Install on $NAS"
ssh "$NAS" "sudo mkdir -p '$DATA/.orderfood' && sudo sh -c 'cat > \"$DATA/.orderfood/thuisbezorgd.json\"' && sudo chown -R $OWNER:$OWNER '$DATA' && sudo chmod 700 '$DATA' '$DATA/.orderfood' && sudo chmod 600 '$DATA/.orderfood/thuisbezorgd.json'" < "$CREDS"
# The server keeps the sign-in in memory, so it must start again to read the
# new file. Nothing to do if the container does not exist yet.
ssh "$NAS" "sudo docker restart '$CONTAINER' >/dev/null 2>&1 && echo '    Restarted $CONTAINER.' || echo '    $CONTAINER is not running yet (fine on the first run).'"

echo "Done. The credentials file is in $DATA/.orderfood on $NAS."
echo "A copy stays on this Mac at $CREDS; it opens only with ORDERFOOD_MCP_KEY."
