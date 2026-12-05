#!/bin/bash
#
# Batch login multiple Qobuz accounts and add tokens to ARCOD
#
# Usage: ./qobuz-batch-login.sh accounts.txt
#
# accounts.txt format (one per line):
#   email:password
#
# Requires: ARCOD_ADMIN_TOKEN env var set
#

ACCOUNTS_FILE="$1"
APP_ID="798273057"
API_BASE="https://www.qobuz.com/api.json/0.2"
ARCOD_API="https://api.arcod.xyz"

if [ -z "$ACCOUNTS_FILE" ]; then
    echo "Usage: $0 <accounts.txt>"
    echo "File format: email:password (one per line)"
    exit 1
fi

if [ -z "$ARCOD_ADMIN_TOKEN" ]; then
    echo "[!] Set ARCOD_ADMIN_TOKEN env var"
    exit 1
fi

if [ ! -f "$ACCOUNTS_FILE" ]; then
    echo "[!] File not found: $ACCOUNTS_FILE"
    exit 1
fi

SUCCESS=0
FAILED=0

while IFS=: read -r EMAIL PASSWORD; do
    [ -z "$EMAIL" ] && continue
    [[ "$EMAIL" == \#* ]] && continue

    echo -n "[*] $EMAIL... "

    RESPONSE=$(curl -s "$API_BASE/user/login" \
        -X POST \
        -H "Content-Type: application/x-www-form-urlencoded" \
        -H "X-App-Id: $APP_ID" \
        -H "User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" \
        --data-urlencode "email=$EMAIL" \
        --data-urlencode "password=$PASSWORD" \
        -d "app_id=$APP_ID")

    TOKEN=$(echo "$RESPONSE" | python3 -c "import sys,json; d=json.loads(sys.stdin.read()); print(d.get('user_auth_token',''))" 2>/dev/null)

    if [ -z "$TOKEN" ]; then
        MSG=$(echo "$RESPONSE" | python3 -c "import sys,json; d=json.loads(sys.stdin.read()); print(d.get('message','unknown error'))" 2>/dev/null)
        echo "FAILED ($MSG)"
        FAILED=$((FAILED + 1))
        continue
    fi

    ADD_RESPONSE=$(curl -s "$ARCOD_API/admin/tokens" \
        -X POST \
        -H "Content-Type: application/json" \
        -H "Authorization: Bearer $ARCOD_ADMIN_TOKEN" \
        -d "{\"token\": \"$TOKEN\", \"label\": \"$EMAIL\"}")

    OK=$(echo "$ADD_RESPONSE" | python3 -c "import sys,json; d=json.loads(sys.stdin.read()); print(d.get('success',''))" 2>/dev/null)

    if [ "$OK" = "True" ] || [ "$OK" = "true" ]; then
        echo "OK (added)"
        SUCCESS=$((SUCCESS + 1))
    else
        ERR=$(echo "$ADD_RESPONSE" | python3 -c "import sys,json; d=json.loads(sys.stdin.read()); print(d.get('error',''))" 2>/dev/null)
        echo "TOKEN OK but add failed ($ERR)"
        SUCCESS=$((SUCCESS + 1))
    fi

    # Random delay between logins (2-5s) to not look suspicious
    sleep $(( RANDOM % 4 + 2 ))

done < "$ACCOUNTS_FILE"

echo ""
echo "[Done] $SUCCESS succeeded, $FAILED failed"
