#!/usr/bin/env bash
# openagent.email — print the exact DNS records you must create.
#
# Reads .env in the repo root, asks for your server's public IPv4 (or take it
# as $1), and prints copy-pasteable A / MX / SPF / DKIM / DMARC records.
#
# DKIM: after `docker compose up -d` has run once, the public key is read from
# ./docker-data/dms/config/opendkim/keys/<DOMAIN>/mail.txt. If it's not there
# yet, we print the command to generate it instead.

set -euo pipefail
cd "$(dirname "$0")/.."

# ── load .env ────────────────────────────────────────────────────────────────
if [ ! -f .env ]; then
  echo "ERROR: .env not found. Run: cp .env.example .env  (and fill it in)" >&2
  exit 1
fi
set -a; # shellcheck disable=SC1091
. ./.env; set +a

: "${DOMAIN:?DOMAIN is not set in .env}"

# ── server IP: argument, or prompt ──────────────────────────────────────────
JSON_OUTPUT=0
if [ "${1:-}" = "--json" ]; then
  JSON_OUTPUT=1
  shift
fi
SERVER_IP="${1:-}"
if [ -z "$SERVER_IP" ]; then
  if [ -t 0 ]; then
    read -rp "Public IPv4 of this server: " SERVER_IP
  else
    SERVER_IP="<YOUR-SERVER-IPv4>"
  fi
fi

MAIL_HOST="mail.${DOMAIN}"
DKIM_KEY_FILE="docker-data/dms/config/opendkim/keys/${DOMAIN}/mail.txt"

docker_data_eacces() {
  echo "ERROR: cannot read '$1' (EACCES / permission denied)." >&2
  echo "Re-run with sudo: sudo ./deploy/dns-records.sh" >&2
  exit 1
}

# DMS commonly creates this tree as root. Do not silently claim that DKIM has
# not been generated when the real problem is that this user cannot read it.
require_docker_data_access() {
  local path="docker-data"
  local part
  for part in dms config opendkim keys "$DOMAIN"; do
    [ -e "$path" ] || return 0
    { [ -r "$path" ] && [ -x "$path" ]; } || docker_data_eacces "$path"
    path="${path}/${part}"
  done
  [ -e "$path" ] || return 0
  { [ -r "$path" ] && [ -x "$path" ]; } || docker_data_eacces "$path"
  [ ! -e "$DKIM_KEY_FILE" ] || [ -r "$DKIM_KEY_FILE" ] || docker_data_eacces "$DKIM_KEY_FILE"
}

require_docker_data_access


if [ "$JSON_OUTPUT" -eq 1 ]; then
  if ! command -v python3 >/dev/null 2>&1; then
    echo "ERROR: --json requires python3." >&2
    exit 1
  fi
  if ! python3 -c 'import ipaddress,sys; ipaddress.IPv4Address(sys.argv[1])' "$SERVER_IP" >/dev/null 2>&1; then
    echo "ERROR: --json requires a real server IPv4 address." >&2
    exit 1
  fi
  python3 - "$DOMAIN" "$MAIL_HOST" "$SERVER_IP" "$DKIM_KEY_FILE" <<'PY'
import json, sys, pathlib, re
domain, mail_host, server_ip, key_file = sys.argv[1:5]
dkim_value = None
path = pathlib.Path(key_file)
if path.is_file():
    text = path.read_text()
    chunks = re.findall(r'"([^"]*)"', text)
    if chunks:
        raw = "".join(chunks)
    else:
        raw = "".join(text.split())
        raw = re.sub(r"^[^(]*\(\s*", "", raw)
        raw = re.sub(r"\)[^)]*$", "", raw)
    dkim_value = raw.strip() or None
    if dkim_value is not None:
        key = re.search(r'(?:^|;)\s*p=([^;\s]*)', dkim_value)
        if key is None or not key.group(1):
            dkim_value = None
records = [
  {"type": "A", "name": mail_host + ".", "value": server_ip, "required": True},
  {"type": "MX", "name": domain + ".", "value": "10 " + mail_host + ".", "required": True},
  {"type": "TXT", "name": domain + ".", "value": "v=spf1 mx ~all", "required": True, "purpose": "SPF"},
  {"type": "TXT", "name": "mail._domainkey." + domain + ".", "value": dkim_value, "required": True, "purpose": "DKIM", "generated": dkim_value is not None},
  {"type": "TXT", "name": "_dmarc." + domain + ".", "value": "v=DMARC1; p=quarantine; rua=mailto:postmaster@" + domain, "required": True, "purpose": "DMARC"},
  {"type": "PTR", "name": server_ip, "value": mail_host, "required": True, "purpose": "reverse DNS at the VPS host"},
]
print(json.dumps({
  "domain": domain,
  "records": records,
  "rules": [
    "If an SPF TXT record already exists, merge this policy into it instead of adding a second SPF record.",
    "Ask a person before adding or replacing an MX record.",
    "After publishing, verify the records with deploy/doctor.sh.",
  ],
}, ensure_ascii=False, indent=2))
PY
  exit 0
fi

cat <<EOF

────────────────────────────────────────────────────────────────────────────
 DNS records for ${DOMAIN}
 Create these at your DNS provider (Cloudflare, Route53, Namecheap, ...).
 TTL 300 everywhere is fine while setting up.
────────────────────────────────────────────────────────────────────────────

1) A record — the mail server itself
   ${MAIL_HOST}.   A   ${SERVER_IP}
   (add AAAA too if the server has IPv6)

2) MX record — deliver all mail for the domain here
   ${DOMAIN}.   MX   10 ${MAIL_HOST}.

3) SPF — only the MX host may send for this domain
   ${DOMAIN}.   TXT   "v=spf1 mx ~all"

4) DKIM — mail signing
EOF

if [ -f "$DKIM_KEY_FILE" ]; then
  # DMS writes a standard bind-style TXT record; normalize to a single-line
  # value for providers that want the bare "v=DKIM1; k=rsa; p=..." string.
  DKIM_VALUE="$(tr -d '\n' < "$DKIM_KEY_FILE" | sed -e 's/^[^(]*( *//' -e 's/)[^)]*$//' -e 's/"[[:space:]]*"//g' -e 's/"//g' -e 's/^ *//' -e 's/ *$//')"
  cat <<EOF
   mail._domainkey.${DOMAIN}.   TXT   "${DKIM_VALUE}"
   (source: ${DKIM_KEY_FILE})
EOF
else
  cat <<EOF
   NOT GENERATED YET. Start the stack once, then either re-run this script:
     docker compose up -d && sudo ./deploy/dns-records.sh
   or generate the key manually:
     docker compose run --rm mailserver setup config dkim domain ${DOMAIN} selector mail
   The record to publish will be in:
     ${DKIM_KEY_FILE}
EOF
fi

cat <<EOF

5) DMARC — default policy
   _dmarc.${DOMAIN}.   TXT   "v=DMARC1; p=quarantine; rua=mailto:postmaster@${DOMAIN}"
   Start with p=quarantine. For the first observation week, you may use p=none. After doctor.sh is green, move to p=reject.

6) Reverse DNS (PTR) — set at your VPS HOST (not your DNS provider):
   ${SERVER_IP}  ->  ${MAIL_HOST}
   (DO/Vultr: rename the droplet/instance to ${MAIL_HOST}; Hetzner/AWS: set rDNS in console)

────────────────────────────────────────────────────────────────────────────
 When DNS has propagated, verify everything with:  sudo ./deploy/doctor.sh
────────────────────────────────────────────────────────────────────────────
EOF
