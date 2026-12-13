#!/usr/bin/env bash
# 检查暂存内容、提交信息和即将推送的 Git 对象。命中时只报告来源类型。
set -euo pipefail
umask 077

root=$(git rev-parse --show-toplevel) || exit 2
tmp=$(mktemp -d) || exit 2
trap 'rm -rf -- "$tmp"' EXIT

rules="$tmp/rules"
printf '%s\n' \
  'BEGIN ([[:alnum:]]+ )*PRIVATE KEY' \
  'claude\.ai/(code/(session[_/]|shared?/)|share/)[[:alnum:]_-]{8,}' \
  '(^|[^[:alnum:]_])session_01[[:alnum:]]{16,}' \
  '^[[:blank:]]*Claude-Session:[[:blank:]]*[^[:space:]]' > "$rules"
# 推送时只检查远端还没有的对象（见 scan_push），所以私有清单同样适用：
# 绕过了提交检查（--no-verify、rebase、cherry-pick）的提交也会在推送前被拦下。
if [ -f "$root/private/leak-patterns.txt" ]; then
  awk '!/^[[:space:]]*(#|$)/' "$root/private/leak-patterns.txt" >> "$rules"
else
  echo 'check-leaks: 未找到本地敏感词清单，使用内置规则' >&2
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

scan_push() {
  local remote=${1:-}
  local local_oid remote_oid
  local -a codes=(0 0)
  while read -r _ local_oid _ remote_oid; do
    # 全零的本地对象代表删除远端引用。
    [[ "$local_oid" =~ ^0+$ ]] && continue
    printf '%s\n' "$local_oid"
    if ! [[ "$remote_oid" =~ ^0+$ ]] && git cat-file -e "$remote_oid" 2>/dev/null; then
      printf '^%s\n' "$remote_oid"
    fi
  done > "$tmp/refs"
  [ -s "$tmp/refs" ] || return 0
  # 仅排除目标远端已有的跟踪引用（未指定远端时退回全部 refs/remotes），避免经私有远端绕过公网推送检查
  if [ -n "$remote" ]; then
    git for-each-ref --format='^%(objectname)' "refs/remotes/$remote" >> "$tmp/refs"
  else
    git for-each-ref --format='^%(objectname)' refs/remotes >> "$tmp/refs"
  fi

  if ! git rev-list --objects --no-object-names --stdin < "$tmp/refs" > "$tmp/objects" 2>/dev/null; then
    echo 'check-leaks: 无法列出即将推送的对象' >&2
    exit 2
  fi
  # 同一对象只读一次。提交信息、标签说明和文件内容都在此检查。
  git cat-file --batch < "$tmp/objects" 2>/dev/null | match || codes=("${PIPESTATUS[@]}")
  if [ "${codes[0]}" -ne 0 ]; then
    echo 'check-leaks: 无法读取即将推送的对象' >&2
    exit 2
  fi
  check_result '即将推送的 Git 对象' "${codes[1]}"
}

if [ "${1:-}" = --message ] && [ "$#" -eq 2 ]; then
  scan '提交信息' < "$2"
elif [ "${1:-}" = --push ] && { [ "$#" -eq 1 ] || [ "$#" -eq 2 ]; }; then
  scan_push "${2:-}"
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
  echo '用法：check-leaks.sh [--message 提交信息文件 | --push]' >&2
  exit 2
fi

exit "$blocked"
