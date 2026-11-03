#!/bin/sh
# Real-git check: two branches each append a function at the end of the same
# file. Stock git conflicts; with tandem-merge as the merge driver it merges
# cleanly. Usage: git-driver.sh <path-to-tandem-merge>
set -eu
BIN=$1
dir=$(mktemp -d)
cd "$dir"
git init -q -b main
git config user.name t && git config user.email t@tandem.invalid
printf '* text=auto eol=lf\n' > .gitattributes
printf 'export function one() {\n  return 1;\n}\n' > a.ts
git add -A && git commit -qm base
git checkout -qb ours && printf '\nexport function two() {\n  return 2;\n}\n' >> a.ts && git commit -qam ours
git checkout -q main && git checkout -qb theirs && printf '\nexport function three() {\n  return 3;\n}\n' >> a.ts && git commit -qam theirs

git checkout -q ours
if git merge -q --no-edit theirs >/dev/null 2>&1; then echo "FAIL: stock git merged cleanly (fixture is wrong)"; exit 1; fi
git merge --abort
echo "ok   stock git conflicts"

git config merge.tandem.driver "$BIN %O %A %B %P"
printf '*.ts merge=tandem\n' >> .gitattributes && git commit -qam "use tandem driver"
git merge -q --no-edit theirs
grep -q 'function two' a.ts && grep -q 'function three' a.ts
echo "ok   tandem-merge driver merges cleanly"
