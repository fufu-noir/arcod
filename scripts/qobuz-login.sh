#!/bin/bash
#
# Login to Qobuz and get user_auth_token
# Usage: ./qobuz-login.sh <email> <password>
#
# With --add flag, also adds the token to the ARCOD server:
#   ./qobuz-login.sh <email> <password> --add
#

EMAIL="$1"
PASSWORD="$2"
ADD_FLAG="$3"

APP_ID="798273057"
API_BASE="https://www.qobuz.com/api.json/0.2"
ARCOD_API="https://api.arcod.xyz"

if [ -z "$EMAIL" ] || [ -z "$PASSWORD" ]; then
    echo "Usage: $0 <email> <password> [--add]"
    exit 1
fi

echo "[*] Logging in as $EMAIL..."

RESPONSE=$(curl -s "$API_BASE/user/login" \
    -X POST \
    -H "Content-Type: application/x-www-form-urlencoded" \
    -H "X-App-Id: $APP_ID" \
    -H "User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" \
    -d "email=$(python3 -c "import urllib.parse; print(urllib.parse.quote('$EMAIL'))")&password=$(python3 -c "import urllib.parse; print(urllib.parse.quote('$PASSWORD'))")&app_id=$APP_ID")

TOKEN=$(echo "$RESPONSE" | python3 -c "import sys,json; d=json.loads(sys.stdin.read()); print(d.get('user_auth_token',''))" 2>/dev/null)
NAME=$(echo "$RESPONSE" | python3 -c "import sys,json; d=json.loads(sys.stdin.read()); u=d.get('user',{}); print(u.get('display_name', u.get('login','')))" 2>/dev/null)
SUB=$(echo "$RESPONSE" | python3 -c "import sys,json; d=json.loads(sys.stdin.read()); print(d.get('user',{}).get('credential',{}).get('description',''))" 2>/dev/null)

if [ -z "$TOKEN" ]; then
    echo "[!] Login failed:"
    echo "$RESPONSE" | python3 -m json.tool 2>/dev/null || echo "$RESPONSE"
    exit 1
fi

echo "[+] Success!"
echo "    Name: $NAME"
echo "    Subscription: $SUB"
echo "    Token: $TOKEN"

if [ "$ADD_FLAG" = "--add" ]; then
    if [ -z "$ARCOD_ADMIN_TOKEN" ]; then
        echo "[!] Set ARCOD_ADMIN_TOKEN env var to add token to server"
        exit 1
    fi
    echo "[*] Adding to ARCOD server..."
    ADD_RESPONSE=$(curl -s "$ARCOD_API/admin/tokens" \
        -X POST \
        -H "Content-Type: application/json" \
        -H "Authorization: Bearer $ARCOD_ADMIN_TOKEN" \
        -d "{\"token\": \"$TOKEN\", \"label\": \"$EMAIL\"}")
    echo "    $ADD_RESPONSE"
fi
