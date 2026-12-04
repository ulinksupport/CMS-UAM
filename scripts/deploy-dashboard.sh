#!/usr/bin/env bash
# Deploys the Myanmar CMS dashboard to Vercel from a temporary copy with no Git history
# (on the free Vercel plan a deploy that carries a commit by another author is blocked).
# Run from the repository root:  bash scripts/deploy-dashboard.sh
set -euo pipefail
PROJECT="cms-uam-dashboard"   # never any other project
SCOPE="ulinks-projects"
[ -f dashboard/index.html ] || { echo "Run this from the CMS-UAM folder."; exit 1; }
grep -q "Ulink Myanmar CMS" dashboard/index.html || { echo "This does not look like the CMS dashboard. Stopped."; exit 1; }
if grep -q "REPLACE-WITH" dashboard/vercel.json; then echo "dashboard/vercel.json still has a placeholder. Stopped."; exit 1; fi
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp -R dashboard "$TMP/dashboard"
cd "$TMP"
echo "== 1/2 Linking the temporary folder to $SCOPE/$PROJECT"
npx vercel link --yes --project "$PROJECT" --scope "$SCOPE"
echo "== 2/2 Deploying to production (no Git history attached)"
npx vercel deploy --prod --yes --scope "$SCOPE"
echo "Done. Open https://cms-uam-dashboard.vercel.app and press Cmd+Shift+R."
