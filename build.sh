#!/bin/sh
# Package the plugin as an .xpi (a zip with manifest.json at the root) and
# write the matching updates.json for Zotero's auto-update.
# Release: attach both files from dist/ to a GitHub release tagged v<version>.
set -eu
cd "$(dirname "$0")"

field() { sed -n "s/.*\"$1\": *\"\([^\"]*\)\".*/\1/p" quick-highlight/manifest.json | head -n 1; }
version=$(field version)
id=$(field id)
min=$(field strict_min_version)
repo="kleinlennart/zotero-quick-highlight"

mkdir -p dist
xpi="quick-highlight-$version.xpi"
rm -f "dist/$xpi"
(cd quick-highlight && zip -q -r -X "../dist/$xpi" manifest.json bootstrap.js prefs.js)

hash=$(shasum -a 256 "dist/$xpi" | cut -d ' ' -f 1)
cat > dist/updates.json <<EOF
{
  "addons": {
    "$id": {
      "updates": [
        {
          "version": "$version",
          "update_link": "https://github.com/$repo/releases/download/v$version/$xpi",
          "update_hash": "sha256:$hash",
          "applications": {
            "zotero": {
              "strict_min_version": "$min"
            }
          }
        }
      ]
    }
  }
}
EOF

echo "Built dist/$xpi and dist/updates.json"
