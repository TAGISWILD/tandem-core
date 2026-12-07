// Template for /install.sh; placeholders are filled in by script.ts.
export const SH = String.raw`#!/bin/sh
# Tandem CLI installer for macOS and Linux:
#   curl -fsSL __ORIGIN__/install.sh | sh
set -eu
PACKAGE='__PACKAGE__'
MIN_NODE=__MIN_NODE__
AUTH_HOST='__HOST__'

major=0
if command -v node >/dev/null 2>&1; then
  major=$(node --version | sed 's/^v//; s/\..*//')
fi
if [ "$major" -lt "$MIN_NODE" ]; then
  echo "Node.js $MIN_NODE or newer is required (found: $(command -v node >/dev/null 2>&1 && node --version || echo none))." >&2
  echo "Install it from https://nodejs.org (or: brew install node), then run this again." >&2
  exit 1
fi

echo "Installing $PACKAGE from npm..."
if ! npm install --global "$PACKAGE"; then
  echo "npm install failed. If it was a permissions error, see https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally" >&2
  exit 1
fi

echo
echo "Tandem CLI installed."
if [ "$AUTH_HOST" != "tandem.ethiccode.in" ]; then
  echo "This server is $AUTH_HOST. Add this to your shell profile:"
  echo "  export TANDEM_AUTH_HOST=$AUTH_HOST"
fi
echo "Next: run  tandem login  to sign in with GitHub."
`;
