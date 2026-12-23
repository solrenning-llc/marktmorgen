#!/bin/bash
# Installs the reviewers' server (AGENTS.md, RA (d)) on an Ubuntu 24.04 of its own, as root:
#
#   bash install.sh
#
# It asks for three things, which only the owner has and nobody else sees: OpenRouter's key, the number of the GitHub App
# and the App's private key. Nothing typed is shown, and no message has it. Run again, it puts everything as this file
# says and keeps what is not typed again, the runs already made and the first PR reviewed.
#
# Everything is under /srv/review: program (this repository's tools, from main), mirror.git (the repository), packages
# (what its tests need), state (the runs), work (their copies) and config.json. The keys are in /etc: OpenRouter's
# in nginx's folder, which adds it to each call (openrouter.conf), and the App's in /etc/review. serve.py runs from a timer.
set -euo pipefail
umask 022
export DEBIAN_FRONTEND=noninteractive LC_ALL=C.UTF-8

REPO=solrenning-llc/marktmorgen
AUTHOR_OF=5920          # the server reviews the PRs of who wrote this one
REDIS=7.4.12            # the version line of the CI's Redis, with its SHA-256 from github.com/redis/redis-hashes
REDIS_SHA256=56588ee1648539556f2b6cf4e873e3734afbbe40fa952fec2fcd6b6d7dae2924
NODE=24                 # the CI's Node
ROOT=/srv/review
KEY_CONF=/etc/nginx/openrouter.key.conf
APP_KEY=/etc/review/app.pem

say() { printf '\n== %s\n' "$*"; }
fail() { printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }
get() { curl -fsS --proto '=https' --retry 3 "$@"; }

[ "$(id -u)" = 0 ] || fail "run it as root"
. /etc/os-release
[ "$ID $VERSION_ID" = "ubuntu 24.04" ] || fail "this is $PRETTY_NAME, and the server is an Ubuntu 24.04"
case $(uname -m) in x86_64) arch=x64;; aarch64) arch=arm64;; *) fail "no Node for $(uname -m)";; esac
work=$(mktemp -d); trap 'stty echo 2>/dev/null || true; rm -rf "$work"' EXIT
systemctl stop review.timer review.service 2>/dev/null || true
sed -i '/ openrouter\.ai$/d' /etc/hosts   # so the key is checked with the real one

say "What only the owner has"
hidden() { IFS= read -rsp "$1" "$2" </dev/tty; echo; }
hidden "OpenRouter's key$([ -s $KEY_CONF ] && echo ' (Enter keeps the one that is here)'): " key
if [ -n "$key" ]; then
  [[ $key =~ ^[A-Za-z0-9_-]+$ ]] || fail "that is not a key"
  code=$(printf 'header = "Authorization: Bearer %s"\n' "$key" | curl -sS -K - -o /dev/null -w '%{http_code}' https://openrouter.ai/api/v1/key)
  [ "$code" = 200 ] || fail "OpenRouter answered $code to that key"
elif [ ! -s $KEY_CONF ]; then fail "no key was typed"; fi
app=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["app"])' $ROOT/config.json 2>/dev/null || true)
read -rp "The number of the GitHub App (App ID)${app:+ (Enter keeps $app)}: " typed </dev/tty
app=${typed:-$app}; [[ $app =~ ^[0-9]+$ ]] || fail "the App ID is a number"
echo "The App's private key: paste the whole file, from its first line to its last, and Enter$([ -s $APP_KEY ] && echo ' (Enter alone keeps the one that is here)')."
stty -echo </dev/tty
pem=
while IFS= read -r line </dev/tty; do
  line=${line%$'\r'}; [ -n "$line$pem" ] || break
  pem+=$line$'\n'; [[ $line == "-----END "* ]] && break
done
stty echo </dev/tty
if [ -n "$pem" ]; then printf %s "$pem" | openssl pkey -noout 2>/dev/null || fail "that is not a private key"
elif [ ! -s $APP_KEY ]; then fail "no private key was pasted"; fi

say "Ubuntu's packages"
apt-get update -q
apt-get install -qy --no-install-recommends build-essential ca-certificates curl git nginx-light openssl python3 \
  unattended-upgrades util-linux xz-utils
rm -f /etc/nginx/sites-enabled/default   # nothing here answers anyone outside this machine

say "Node $NODE"
get https://nodejs.org/dist/latest-v$NODE.x/SHASUMS256.txt | grep -E "  node-v$NODE[.0-9]+-linux-$arch\.tar\.xz$" > "$work/node.sum"
node=$(cut -d' ' -f3 "$work/node.sum")
(cd "$work" && get -O "https://nodejs.org/dist/latest-v$NODE.x/$node" && sha256sum -c --quiet node.sum)
rm -rf /usr/local/lib/node_modules/npm
tar -xJf "$work/$node" -C /usr/local --strip-components=1 --no-same-owner --wildcards '*/bin/*' '*/lib/*'

say "Redis $REDIS"
if ! /usr/local/bin/redis-server --version 2>/dev/null | grep -q "v=$REDIS "; then
  get -o "$work/redis.tar.gz" "https://download.redis.io/releases/redis-$REDIS.tar.gz"
  echo "$REDIS_SHA256  $work/redis.tar.gz" | sha256sum -c --quiet
  tar -xzf "$work/redis.tar.gz" -C "$work" --no-same-owner
  make -C "$work/redis-$REDIS" -j"$(nproc)" redis-server > "$work/redis.log" 2>&1 || { tail -30 "$work/redis.log"; fail "Redis was not built"; }
  install -m 755 "$work/redis-$REDIS/src/redis-server" /usr/local/bin/redis-server
fi

say "Users and folders"
# one user for each reviewer's tests, and one that installs the packages: none can enter, and none has a password
for u in review-terra review-neon review-npm; do
  id "$u" >/dev/null 2>&1 || useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$u"
done
# no test may open the line between a virtual machine and its host, which a network of its own does not close (AF_VSOCK)
printf 'install vsock /bin/false\n' > /etc/modprobe.d/review.conf
install -d -m 755 $ROOT $ROOT/work
install -d -m 700 $ROOT/state $ROOT/home /etc/review

say "The keys"
if [ -n "$key" ]; then (umask 077; printf 'proxy_set_header Authorization "Bearer %s";\n' "$key" > $KEY_CONF); fi
if [ -n "$pem" ]; then (umask 077; printf %s "$pem" > $APP_KEY); fi
chmod 600 $KEY_CONF $APP_KEY; key=; pem=

say "The repository"
[ -d $ROOT/mirror.git ] || git init -q --bare -b main $ROOT/mirror.git
git -C $ROOT/mirror.git remote remove origin 2>/dev/null || true
git -C $ROOT/mirror.git remote add origin https://github.com/$REPO.git
git -C $ROOT/mirror.git fetch -q --no-tags origin +refs/heads/main:refs/heads/main
git -C $ROOT/mirror.git show main:tooling/api-review/server/update.sh > "$work/update.sh"

say "The key's proxy"
# a certificate for openrouter.ai that only this machine's reviewers trust, by an authority whose key is not kept
(cd "$work"
 openssl req -x509 -newkey rsa:3072 -nodes -days 3650 -subj "/CN=reviewers' server" -keyout ca.pem -out ca.crt \
   -addext "basicConstraints=critical,CA:true,pathlen:0" -addext "keyUsage=critical,keyCertSign" 2>/dev/null
 openssl req -newkey rsa:3072 -nodes -subj "/CN=openrouter.ai" -keyout leaf.pem -out leaf.csr 2>/dev/null
 openssl x509 -req -in leaf.csr -CA ca.crt -CAkey ca.pem -CAcreateserial -days 3649 -out leaf.crt -extfile <(printf '%s\n' \
   "subjectAltName=DNS:openrouter.ai" "basicConstraints=critical,CA:false" "keyUsage=critical,digitalSignature" \
   "extendedKeyUsage=serverAuth" "authorityKeyIdentifier=keyid") 2>/dev/null
 install -m 644 ca.crt /etc/review/ca.crt; install -m 644 leaf.crt /etc/review/openrouter.crt
 install -m 600 leaf.pem /etc/review/openrouter.pem)
git -C $ROOT/mirror.git show main:tooling/api-review/server/openrouter.conf > /etc/nginx/conf.d/openrouter.conf
nginx -t -q
systemctl enable -q nginx; systemctl restart nginx

say "The program, the packages and the browser (some minutes)"
bash "$work/update.sh"

say "The configuration"
python3 -I $ROOT/program/tooling/api-review/server/configure.py $ROOT "$app" $APP_KEY $REPO $AUTHOR_OF

say "What a review needs, tried on this machine"
SSL_CERT_FILE=$ROOT/ca.pem HOME=$ROOT/home python3 -I $ROOT/program/tooling/api-review/server/selftest.py $ROOT/config.json

say "The timer"
cp $ROOT/program/tooling/api-review/server/review.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl enable -q --now review.timer
say "DONE: the server reviews by itself from now on. What it does: journalctl -u review"
