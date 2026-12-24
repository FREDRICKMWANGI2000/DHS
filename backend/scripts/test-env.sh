#!/usr/bin/env bash
# Points the backend test suites at an isolated test database. SOURCE it, don't run it:
#
#   source backend/scripts/test-env.sh                # uses dsh_gateway_test
#   DSH_TEST_DB=dsh_test_qa source backend/scripts/test-env.sh
#
# It reads DATABASE_URL from the repo-root .env.local WITHOUT printing it, swaps only the database
# name, and refuses dsh_db. It also forces every RouterOS write switch off, so a test can never reach
# the real CHR with write access whatever .env.local says. dotenv in the app does not override
# variables already set here.

_dsh_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
_dsh_db="${DSH_TEST_DB:-dsh_gateway_test}"

if [ "$_dsh_db" = "dsh_db" ] || ! printf '%s' "$_dsh_db" | grep -Eq '^dsh_[a-z0-9_]*test[a-z0-9_]*$'; then
  echo "test-env.sh: refusing test database '$_dsh_db' (must look like dsh_*test*, never dsh_db)" >&2
  return 1 2>/dev/null || exit 1
fi

_dsh_base=$(grep -m1 '^DATABASE_URL=' "$_dsh_root/.env.local" 2>/dev/null | cut -d= -f2- | tr -d "\"'")
if [ -z "$_dsh_base" ]; then
  echo "test-env.sh: DATABASE_URL not found in .env.local" >&2
  return 1 2>/dev/null || exit 1
fi

export DATABASE_URL=$(printf '%s' "$_dsh_base" | sed -E "s#/[^/?]+(\?|\$)#/${_dsh_db}\1#")
export ROUTEROS_ENABLED=false
export ROUTEROS_DEVICE_VERIFICATION_ENABLED=false
export ROUTEROS_PROVISIONING_ENABLED=false
export ROUTEROS_ALLOW_MUTATIONS=false

echo "test-env.sh: tests -> database '${_dsh_db}', RouterOS switches off"
unset _dsh_root _dsh_db _dsh_base
