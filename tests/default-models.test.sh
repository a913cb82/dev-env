#!/usr/bin/env bash
# Regression test for the default model selection in pi/agent/settings.json:
# new sessions start on opencode-go/deepseek-v4.1-flash, and the cycled
# enabledModels are exactly deepseek-v4.1-flash and muse-spark-1.3-contributor
# (provider/modelId form, same as --models).
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

node -e '
const fs = require("node:fs");
const assert = (cond, name) => { if (!cond) { console.error("FAIL: " + name); process.exit(1); } };
const s = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
assert(s.defaultProvider === "opencode-go", "defaultProvider is opencode-go (got " + s.defaultProvider + ")");
assert(s.defaultModel === "deepseek-v4.1-flash", "defaultModel is deepseek-v4.1-flash (got " + s.defaultModel + ")");
const expected = [
  "opencode-go/deepseek-v4.1-flash",
  "opencode-go/muse-spark-1.3-contributor",
];
assert(JSON.stringify(s.enabledModels) === JSON.stringify(expected),
  "enabledModels is " + JSON.stringify(expected) + " (got " + JSON.stringify(s.enabledModels) + ")");
' "$REPO/pi/agent/settings.json" || exit 1

echo "PASS: default models"
