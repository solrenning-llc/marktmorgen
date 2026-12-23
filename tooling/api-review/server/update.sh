#!/bin/bash
# Brings what main says to the reviewers' server, before each pass (review.service): the program, the certificates it
# trusts and, when package-lock.json changed, the packages and the browser that the tests use. What was there stays in
# use until the new one is whole, and a pass that stops here is gone on with by the next one.
set -euo pipefail
umask 022
ROOT=${REVIEW_ROOT:-/srv/review}
export LC_ALL=C.UTF-8 HOME=$ROOT/home PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
cd "$ROOT"

# openrouter.ai is this machine, whose proxy has the key; the machine's maker may write /etc/hosts again when it starts
grep -qx '127\.0\.0\.1 openrouter\.ai' /etc/hosts || echo '127.0.0.1 openrouter.ai' >> /etc/hosts
cat /etc/ssl/certs/ca-certificates.crt /etc/review/ca.crt > ca.pem.new; mv ca.pem.new ca.pem

git -C mirror.git fetch -q --no-tags origin +refs/heads/main:refs/heads/main
main=$(git -C mirror.git rev-parse main)
[ "$(cat program/commit 2>/dev/null)" = "$main" ] && exit 0

rm -rf program.new; mkdir program.new
git -C mirror.git archive "$main" tooling/api-review docs package.json package-lock.json | tar -x -C program.new
lock=$(sha256sum < program.new/package-lock.json)
if [ "$(cat packages/lock 2>/dev/null)" != "$lock" ]; then
  # by a user that owns nothing else, since a package's own scripts run here
  rm -rf packages.new; install -d -o review-npm -g review-npm packages.new packages.new/home
  cp program.new/package.json program.new/package-lock.json packages.new/
  as() { (cd packages.new && setpriv --reuid=review-npm --regid=review-npm --clear-groups --no-new-privs \
            env -i PATH="$PATH" HOME="$ROOT/packages.new/home" \
            PLAYWRIGHT_BROWSERS_PATH="$ROOT/packages.new/browsers" "$@"); }
  as npm ci --no-audit --no-fund --loglevel=error
  as node node_modules/playwright-core/cli.js install chromium
  # Ubuntu's packages that the browser needs: the package only says their names, and Ubuntu's own program installs them
  needed=$(as node node_modules/playwright-core/cli.js install-deps --dry-run chromium | grep -o 'no-install-recommends [a-z0-9.+ -]*')
  apt-get update -q; DEBIAN_FRONTEND=noninteractive apt-get install -qy --no-install-recommends -- ${needed#* }
  rm -rf packages.new/home; chown -R root:root packages.new
  printf '%s\n' "$lock" > packages.new/lock
  rm -rf packages.old; [ ! -e packages ] || mv packages packages.old
  mv packages.new packages; rm -rf packages.old
fi
printf '%s\n' "$main" > program.new/commit
rm -rf program.old; [ ! -e program ] || mv program program.old
mv program.new program; rm -rf program.old
echo "the program is main's $main"
