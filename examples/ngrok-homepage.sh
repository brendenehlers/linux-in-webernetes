#!/bin/bash
# Asks for your ngrok authtoken, applies ngrok-homepage.yaml with it, waits
# for the agent and prints the public URL.
set -euo pipefail

manifest="$(dirname "$0")/ngrok-homepage.yaml"

read -rsp "ngrok authtoken (https://dashboard.ngrok.com/get-started/your-authtoken): " token
echo
if [ -z "$token" ]; then
	echo "no authtoken given" >&2
	exit 1
fi

NGROK_ACCESS_TOKEN="$token" envsubst '$NGROK_ACCESS_TOKEN' < "$manifest" | kubectl apply -f -

echo "waiting for the homepage (the first pull of an image takes a while)"
kubectl rollout status deployment/homepage --timeout=300s

echo "waiting for the ngrok agent to come online"
for _ in $(seq 150); do
	logs=$(kubectl logs deployment/ngrok 2>/dev/null || true)
	url=$(grep -o 'url=https://[^ ]*' <<<"$logs" | tail -n 1 | cut -d= -f2- || true)
	if [ -n "$url" ]; then
		echo
		echo "public URL: $url"
		exit 0
	fi
	if grep -q 'ERR_NGROK_' <<<"$logs"; then
		# The agent's readable error (its ERROR: lines) can land a moment after the code.
		sleep 2
		logs=$(kubectl logs deployment/ngrok 2>/dev/null || true)
		message=$(grep '^ERROR:' <<<"$logs" | sed 's/^ERROR: *//' | grep . || true)
		echo >&2
		echo "the ngrok agent failed:" >&2
		echo "${message:-$(grep -o 'ERR_NGROK_[0-9]*' <<<"$logs" | tail -n 1 || true)}" >&2
		exit 1
	fi
	sleep 2
done
echo "the agent has not come online after 5 minutes; see kubectl logs deployment/ngrok" >&2
exit 1
