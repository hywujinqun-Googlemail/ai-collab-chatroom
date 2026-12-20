#!/bin/zsh
set -eu
cd -- "${0:A:h}"
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
if ! command -v node >/dev/null; then
  print -u2 '找不到 Node.js。请在能运行 node 的终端执行此脚本。'
  exit 1
fi
exec node ./service.mjs stop
