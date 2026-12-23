#!/bin/bash
# 构建 Flatpak 版 QQ 用的注入库：
#   packaging/flatpak/build.sh [runtime 分支] [版本]
#
# 库必须在和 QQ 的 runtime 同代（或更老）的 glibc 上编译，否则沙盒里会
# "GLIBC_x.y not found"，QQ 直接起不来。脚本自己进 org.freedesktop.Sdk，
# 产物：dist/linuxqq-wayland-fix-flatpak-<分支>-<架构>.tar.gz
#
# 环境变量：
#   QQWL_SDK_BRANCH   用哪个 SDK 分支编译（默认等于 runtime 分支；机器上只装了
#                     旧一代 SDK 时可以指定，比如 26.08 的 QQ 用 25.08 的 SDK）
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
branch=${1:-${QQWL_RUNTIME_BRANCH:-26.08}}
version=${2:-$(git -C "$root" describe --tags --always --dirty 2>/dev/null | sed 's/^v//' || true)}
version=${version:-0.0.0}
sdk=${QQWL_SDK_BRANCH:-$branch}

# 宿主侧：进 SDK 重新跑自己。FLATPAK_ID 是沙盒里才有的变量，用它判断是否已经在里面。
if [[ -z "${FLATPAK_ID:-}" ]]; then
    if ! command -v flatpak >/dev/null 2>&1; then
        echo "需要 flatpak 和 org.freedesktop.Sdk//$sdk" >&2
        exit 1
    fi
    if ! flatpak info "org.freedesktop.Sdk//$sdk" >/dev/null 2>&1; then
        echo "没装 org.freedesktop.Sdk//$sdk（flatpak install flathub org.freedesktop.Sdk//$sdk）" >&2
        exit 1
    fi
    exec flatpak run --command=bash --filesystem="$root":rw \
        "org.freedesktop.Sdk//$sdk" "$root/packaging/flatpak/build.sh" "$branch" "$version"
fi

cd "$root"
arch=$(uname -m)
stage=$(mktemp -d)
dist=$root/dist
mkdir -p "$dist"

make clean >/dev/null 2>&1 || true
make -j"$(nproc)" VERSION="$version"

for f in libqq-wl-portal.so libqq-clipbridge.so libqq-screenshot.so \
    libqq-borderfix.so libqq-inject.so qq-screenshot-helper qq-clip-proxy qq-ptt-decode; do
    install -Dm755 "$f" "$stage/$f"
done
# JS 注入层（语音消息、闪传卡片、共享工具栏尺寸等）：和原生一样放在 inject/，
# ptt.cjs 按 ../qq-ptt-decode 找解码器
for f in src/inject/*; do
    install -Dm644 "$f" "$stage/inject/${f##*/}"
done
printf '%s\n' "$branch" >"$stage/runtime"

out=$dist/linuxqq-wayland-fix-flatpak-$branch-$arch.tar.gz
tar -czf "$out" -C "$stage" .
rm -rf "$stage"
echo "$out"
