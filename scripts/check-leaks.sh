#!/usr/bin/env bash
# 提交前泄露检查：对暂存文件匹配本地私有敏感词清单（private/leak-patterns.txt，不进 git），
# 并无条件拦截私钥内容。命中则退出 1。
set -uo pipefail

root=$(git rev-parse --show-toplevel) || exit 2
cd "$root" || exit 2
patterns="private/leak-patterns.txt"

mapfile -d '' files < <(git diff --cached --name-only --diff-filter=ACM -z)
[ "${#files[@]}" -eq 0 ] && exit 0

status=0

if grep -I -n -E 'BEGIN (OPENSSH|RSA|EC|DSA) PRIVATE KEY' -- "${files[@]}" 2>/dev/null; then
  echo "check-leaks: 暂存文件中包含私钥内容" >&2
  status=1
fi

if [ -f "$patterns" ]; then
  active=$(grep -v -E '^\s*(#|$)' "$patterns" || true)
  if [ -n "$active" ]; then
    if grep -I -n -E -f <(printf '%s\n' "$active") -- "${files[@]}" 2>/dev/null; then
      echo "check-leaks: 暂存文件命中 $patterns 中的敏感词" >&2
      status=1
    fi
  fi
else
  echo "check-leaks: 警告：未找到 $patterns，只做了私钥检查" >&2
fi

exit $status
