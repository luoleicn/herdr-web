#!/usr/bin/env bash
# 启用仓库自带的 git 钩子（pre-commit 泄露检查）。
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
git config core.hooksPath .githooks
echo "已启用 .githooks（pre-commit 会运行 scripts/check-leaks.sh）"
