#!/bin/bash
# Get the directory where this script is located
SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
cd "$SCRIPT_DIR"

# Run node import.js
node import.js "$@"
EXITCODE=$?

echo ""
echo "Press any key to close..."
read -n 1
exit $EXITCODE
