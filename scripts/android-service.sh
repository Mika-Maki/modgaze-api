#!/system/bin/sh
# Set ROOTFS and PROJECT in the installed copy before enabling it.
export PATH=/system/bin:/system/xbin:/vendor/bin:/product/bin
unset LD_PRELOAD LD_LIBRARY_PATH
umask 077
BASE=/data/adb/modgaze
ROOTFS=/data/data/com.termux/files/home/linux-rootfs
BB=/data/adb/ksu/bin/busybox
SELF=/data/adb/service.d/90-modgaze.sh
PROJECT=/opt/modgaze

disabled() { [ -e "$BASE/disabled" ]; }
log() { printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$*"; }
disabled && exit 0
[ -d "$BASE" ] && [ -x "$BB" ] || exit 1

case "${1:-}" in
  --worker)
    # KernelSU must not wait for Android unlock or network availability.
    exec "$BB" flock -n "$BASE/start.lock" /system/bin/sh "$SELF" --locked
    ;;
  --locked)
    [ ! -f "$BASE/last-run.log" ] || mv -f "$BASE/last-run.log" "$BASE/previous-run.log"
    exec >"$BASE/last-run.log" 2>&1
    log 'Waiting for Android boot and unlocked Termux storage'
    while [ "$(getprop sys.boot_completed)" != 1 ] ||
          [ ! -x "$ROOTFS/usr/bin/env" ] ||
          [ ! -f "$ROOTFS$PROJECT/scripts/boot-start.sh" ]; do
      disabled && exit 0
      sleep 5
    done
    disabled && exit 0
    log 'Preparing private Arch mount namespace'
    "$BB" unshare -m --propagation private /system/bin/sh "$SELF" --namespace
    result=$?
    log "Boot startup finished with exit=$result"
    exit "$result"
    ;;
  --namespace)
    set -e
    # Mounts are private to this launcher and its services, never Android init.
    for directory in proc sys dev tmp; do
      [ -d "$ROOTFS/$directory" ] && [ ! -L "$ROOTFS/$directory" ] || exit 1
    done
    "$BB" mount -t proc proc "$ROOTFS/proc"
    "$BB" mount --rbind /dev "$ROOTFS/dev"
    "$BB" mount --rbind /sys "$ROOTFS/sys"
    "$BB" mount -t tmpfs -o mode=1777,nosuid,nodev,size=128m tmpfs "$ROOTFS/tmp"
    disabled && exit 0
    # Do not carry Android linker settings or interactive shell configuration.
    exec /system/bin/chroot "$ROOTFS" /usr/bin/env -i \
      PATH=/usr/local/sbin:/usr/local/bin:/usr/bin:/bin \
      HOME=/root USER=root LOGNAME=root LANG=C.UTF-8 \
      TUNNEL_PROTOCOL="${TUNNEL_PROTOCOL:-auto}" \
      TUNNEL_ANDROID_BYPASS="${TUNNEL_ANDROID_BYPASS:-off}" \
      /bin/bash "$PROJECT/scripts/boot-start.sh"
    ;;
  '')
    "$BB" setsid /system/bin/sh "$SELF" --worker </dev/null >/dev/null 2>&1 &
    exit 0
    ;;
  *) echo 'usage: 90-modgaze.sh [--worker]' >&2; exit 2;;
esac
