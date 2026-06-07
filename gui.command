#!/bin/bash
# Get the directory where this script is located
SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
cd "$SCRIPT_DIR"

# Run node gui.js
node gui.js "$@"
EXITCODE=$?

echo ""
echo "Press any key to close..."
read -n 1
exit $EXITCODE
