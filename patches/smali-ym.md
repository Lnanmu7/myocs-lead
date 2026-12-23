# Smali 修改：前台服务类型（lead.6）

在反编译的 `smali/ym.smali` 中找到：

```smali
.method public static bridge synthetic o(Lcom/anlanas/myocs/WatchService;Landroid/app/Notification;)V
    .locals 2

    .line 1
    const/16 v0, 0x3e9

    .line 2
    .line 3
    const v1, 0x40000002    # 2.0000005f

    .line 4
    .line 5
    .line 6
    invoke-virtual {p0, v0, p1, v1}, Landroid/app/Service;->startForeground(ILandroid/app/Notification;I)V
```

把 `const v1, 0x40000002` 改为：

```smali
    const v1, 0x2    # FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
```

原因：安装包 AndroidManifest 的 `WatchService` 只声明了 `android:foregroundServiceType="mediaPlayback"`，
但代码传入了 `mediaPlayback | specialUse`（0x40000000 是 specialUse），Android 14+ 会抛 SecurityException
且被 try/catch 吞掉，导致前台服务没有真正启动、退后台被系统杀掉。
