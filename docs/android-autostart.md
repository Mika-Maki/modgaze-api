# Android 开机自启

可以通过 KernelSU 的 `/data/adb/service.d/90-modgaze.sh` 启动 Modgaze API、WebUI 和 cloudflared。安装副本来自 `scripts/android-service.sh`；示例使用 `/data/adb/ksu/bin/busybox`，无需打开 Termux 或进入交互 shell。

安装前，请编辑入口脚本中的两个示例路径：宿主上的 Linux 根文件系统 ROOTFS 为 `/data/data/com.termux/files/home/linux-rootfs`，chroot 内的项目目录 PROJECT 为 `/opt/modgaze`。两者都应改为实际安装路径。

## 启动行为

1. 入口立即转为后台运行，并使用文件锁防止重复启动。
2. 等待 Android 完成启动，并等待 Termux 的加密存储可读；重启后通常需要先解锁手机。
3. 创建独立挂载命名空间，挂载 chroot 所需的 `/proc`、`/dev`、`/sys` 和临时目录，不把挂载传播到 Android 宿主。
4. 在干净的 Linux 环境中执行 `scripts/boot-start.sh`，清理已失效或被无关进程复用的 PID 记录，然后调用 `tunnelup.sh start`。
5. 使用自动传输协议（`TUNNEL_PROTOCOL=auto`）、IPv4，默认沿用 Android / Clash 当前路由（`TUNNEL_ANDROID_BYPASS=off`），不自动绕过 VPN；每次尝试会清理脚本遗留的绕过规则。显式设置的 `TUNNEL_PROTOCOL` 会被保留。就绪失败最多尝试 6 次，每次等待上限 90 秒，重试间隔 10 秒。启动成功后退出引导脚本，不保留周期健康检查。cloudflared 的原有监督进程仍会在它退出后重启它。

宿主入口清空继承环境时只转交两项隧道选项：`TUNNEL_PROTOCOL` 和 `TUNNEL_ANDROID_BYPASS`。手动调用入口时可在宿主显式导出这两项；开机没有交互 shell，如需持久覆盖，可在 root 管理的 service.d 安装副本中显式设置并导出（更新安装副本时保留设置）。更改不会重配已运行的传输协议，需要 restart-tunnel。其它宿主环境不会传给 chroot。当前只按运行记录核验自己启动的进程；旧式存活的纯数字 PID 请先人工确认归属，不会自动接管。

这提供开机启动，不是 Modgaze 崩溃后的自动恢复服务。手机一直未解锁时入口会等待；移除根文件系统或移动项目后，应禁用此入口。

## 查看状态与日志

在 Linux 环境中，切换到配置的项目目录（下例使用示例路径）：

```bash
cd /opt/modgaze
./tunnelup.sh status
cat /proc/1/root/data/adb/modgaze/last-run.log
```

宿主引导日志为 `/data/adb/modgaze/last-run.log`，上一次为 `previous-run.log`。应用与隧道日志继续写到项目的 `run/modgaze-tunnelup.log` 和 `run/cloudflared-tunnelup.log`。

## 禁用与恢复

仅禁用后续开机启动，不停止当前服务：

```bash
touch /proc/1/root/data/adb/modgaze/disabled
```

恢复下次开机启动：

```bash
rm /proc/1/root/data/adb/modgaze/disabled
```

需要立即停止服务时，在项目目录运行 `./tunnelup.sh stop`。

## 不重启手机执行入口

在当前 root Linux 环境执行宿主入口，与开机采用相同的等待、挂载和启动流程：

```bash
nsenter --target 1 --mount --root --wd=/ -- \
  /system/bin/sh /data/adb/service.d/90-modgaze.sh --worker
```

已有正常服务会被识别并保留，不会因重复执行再启动一套。实际整机重启还涉及首次解锁、运营商联网和 KernelSU 的启动调度，需与手动入口验证区分。
