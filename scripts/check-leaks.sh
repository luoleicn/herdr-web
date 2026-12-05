#!/usr/bin/env bash
# 检查实际要提交的内容。命中时只报告来源，避免把敏感值打印到日志。
set -euo pipefail
umask 077

root=$(git rev-parse --show-toplevel) || exit 2
tmp=$(mktemp -d) || exit 2
trap 'rm -rf -- "$tmp"' EXIT

rules="$tmp/rules"
printf '%s\n' 'BEGIN ([[:alnum:]]+ )*PRIVATE KEY' > "$rules"
# Claude 会话链接带着个人会话 id，不进公开仓库（可以写 "Generated with Claude Code"）
printf '%s\n' 'claude\.ai/code/session_' >> "$rules"
if [ -f "$root/private/leak-patterns.txt" ]; then
  awk '!/^[[:space:]]*(#|$)/' "$root/private/leak-patterns.txt" >> "$rules"
else
  echo 'check-leaks: 未找到本地敏感词清单，只检查私钥标记' >&2
fi

blocked=0
match() {
  LC_ALL=C grep -a -E -f "$rules" >/dev/null 2>&1
}

check_result() {
  local source=$1 code=$2
  if [ "$code" -eq 0 ]; then
    printf 'check-leaks: %s命中敏感模式，已拦截\n' "$source" >&2
    blocked=1
  elif [ "$code" -ne 1 ]; then
    echo 'check-leaks: 无法完成敏感模式检查' >&2
    exit 2
  fi
}

scan() {
  local code=0
  match || code=$?
  check_result "$1" "$code"
}

if [ "${1:-}" = --message ] && [ "$#" -eq 2 ]; then
  scan '提交信息' < "$2"
elif [ "$#" -eq 0 ]; then
  cd "$root"
  # A rename is a removal plus a new destination, so its staged blob is checked too.
  git diff --cached --raw -z --no-abbrev --no-renames --diff-filter=ACMT -- > "$tmp/index"
  while IFS= read -r -d '' meta && IFS= read -r -d '' path; do
    read -r _ mode _ oid _ <<< "$meta"
    scan '暂存文件名' <<< "$path"
    if [ "$mode" != 160000 ]; then
      codes=(0 0)
      git cat-file blob "$oid" | match || codes=("${PIPESTATUS[@]}")
      if [ "${codes[0]}" -ne 0 ]; then
        echo 'check-leaks: 无法读取暂存对象' >&2
        exit 2
      fi
      check_result '暂存文件内容' "${codes[1]}"
    fi
  done < "$tmp/index"
else
  echo '用法：check-leaks.sh [--message 提交信息文件]' >&2
  exit 2
fi

exit "$blocked"
