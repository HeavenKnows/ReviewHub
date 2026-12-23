#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
repo=HeavenKnows/ReviewHub
fail() { echo "$*" >&2; exit 1; }
build_only=false
if [[ ${1:-} == --build-only ]]; then build_only=true; shift; fi
[[ $# -le 1 ]] || fail "用法 npm run release:local -- [--build-only] [vX.Y.Z]"
existing=${1:-}
if [[ -n $existing ]]; then
  [[ $existing =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "需要已有的版本标签 vX.Y.Z"
  commit=$(git rev-parse --verify "refs/tags/$existing^{commit}")
else
  [[ -z $(git status --porcelain) ]] || fail "请先提交工作区改动，或指定已有标签"
  commit=$(git rev-parse HEAD)
fi

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
git archive "$commit" | tar -xf - -C "$stage"
version=$(cd "$stage" && node -p "require('./package.json').version")
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "插件版本号无效"
(cd "$stage" && node -e '
  const lock = require("./package-lock.json")
  const {version} = require("./package.json")
  if (lock.version !== version || lock.packages[""].version !== version) {
    throw Error("请同步 package-lock.json 的版本号")
  }
')
tag=v$version
[[ -z $existing || $existing == "$tag" ]] || fail "标签与插件版本不一致"
server=reviewhub-server-$version.tgz
out="$PWD/release/$tag"
echo "构建 ReviewHub $tag ($commit)"
(
  cd "$stage"
  npm ci --ignore-scripts --prefer-offline --no-audit --no-fund
  npm run package
  node scripts/server.cjs
  unzip -tq reviewhub.vsix
  unzip -p reviewhub.vsix extension/package.json | cmp - package.json
  tar -xOf "$server" package/dist/cli.js | cmp - dist/cli.js
  shasum -a 256 reviewhub.vsix "$server" > SHA256SUMS
  mkdir -p "$out"
  cp reviewhub.vsix "$server" SHA256SUMS "$out/"
)
(cd "$out" && shasum -a 256 -c SHA256SUMS)
echo "$out"
if $build_only; then exit 0; fi

[[ $(git remote get-url --push origin) == "git@github.com:$repo.git" ]] || fail "请确认 origin 使用 $repo 的 SSH 地址"
[[ $(gh api "repos/$repo" --jq '.private and .permissions.push') == true ]] || fail "请检查 gh 登录、仓库可见性和写权限"
if [[ -z $existing ]]; then
  [[ $(git branch --show-current) == main && $(git rev-parse HEAD) == "$commit" ]] || fail "仅从 main 当前提交发布新版本"
  if git show-ref --verify --quiet "refs/tags/$tag"; then
    [[ $(git rev-parse "refs/tags/$tag^{commit}") == "$commit" ]] || fail "标签已指向其他提交，请更新版本号"
  else
    git tag -a "$tag" "$commit" -m "ReviewHub $tag"
  fi
  git push --atomic origin "$commit:refs/heads/main" "refs/tags/$tag"
fi
remote=$(git ls-remote --tags origin "refs/tags/$tag" "refs/tags/$tag^{}")
[[ $(echo "$remote" | awk '/\^\{\}$/ {peeled=$1} END {print peeled ? peeled : $1}') == "$commit" ]] || fail "远端标签与构建提交不一致"
cd "$stage"
gh release create "$tag" --repo "$repo" --verify-tag --title "ReviewHub $tag" \
  --notes '在 Cursor 或 VS Code 按 Ctrl+Shift+P，运行 Extensions: Install from VSIX…，选择 reviewhub.vsix。使用 Remote SSH 时请在已连接的远程窗口安装。仅独立部署服务端时需要 .tgz。' \
  reviewhub.vsix "$server" SHA256SUMS
