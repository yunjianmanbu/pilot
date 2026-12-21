# Windows 未签名安装包：下载、放行与校验

适用版本：2.7.0 起的 Windows x64 安装包（`Pilot-<版本>-x64-setup.exe`）。

**现状**：Windows 安装包暂时**没有代码签名证书**（暂不购买，也暂不申请 SignPath 等免费签名通道），
所以 SmartScreen 每次都会拦一次、个别杀毒软件偶尔会把安装包当误报隔离。这不是文件损坏，
也不需要关闭任何安全功能。macOS 2.7.0 的 dmg 已用 Developer ID 签名并通过 Apple 公证，
可以直接双击打开；Linux 仍为 2.6.0 AppImage，首次运行前先 `chmod +x`。

> 官方下载地址只有两处：官网 <https://pilot.medpilot.cc/zh.html#download> 与 GitHub Release。
> 从其他网盘、群文件拿到的安装包请先按本文「校验文件」一节算一遍 SHA-256。

---

## 1. 下载时浏览器拦了一次

Edge 在下载条目上显示「不常下载」或红色盾牌：

1. 打开「下载」列表（Ctrl+J），在 `Pilot-2.7.0-x64-setup.exe` 那一行点「···」。
2. 选「保留」→ 弹窗里选「仍然保留」（有些版本显示「显示详细信息」→「仍然保留」）。

Chrome 在底部下载栏提示「不常下载的文件」或「已阻止」：

1. 点「保留」或「仍要保留不安全文件」。
2. 如果显示「已阻止」，在下载条目上点「···」→「保留不安全的文件」。

这一步只是把文件留在磁盘上，还没有运行它。

## 2. 双击运行时出现「Windows 已保护你的电脑」

这是 SmartScreen 对**未签名发布者**的提醒：

1. 双击 `Pilot-2.7.0-x64-setup.exe`，弹出蓝色窗口「Windows 已保护你的电脑」。
2. 点窗口里的 **「更多信息」**（More info）。
3. 右下角会出现 **「仍要运行」**（Run anyway），点它。

安装向导是普通窗口：勾选是否创建桌面快捷方式、可以选择安装目录；
**安装过程不弹 UAC**，不需要管理员权限，默认装在当前用户目录（`%LOCALAPPDATA%\Programs\Pilot`）。
装完自动启动 Pilot，填好模型 Key 就能用。

## 3. 下载完文件「不见了」——杀毒软件隔离了它

如果下载列表里文件消失、或一点击就被删掉，多半是 Defender 或第三方杀毒软件把它隔离了。
**不要关掉实时防护**，单独把这个文件放回来就行：

**Windows 安全中心**（Microsoft Defender）：

1. 开始菜单搜索「Windows 安全中心」→「病毒和威胁防护」。
2. 点「保护历史记录」→「当前威胁」，找到与 `Pilot-2.7.0-x64-setup.exe` 对应的条目。
3. 点开它 →「操作」→ **「还原」**（或「允许在设备上」）。
4. 如果「允许在设备上」按钮是灰的：回到「病毒和威胁防护」→「病毒和威胁防护设置」下的「管理设置」→
   「排除项」→「添加或删除排除项」→「添加排除项」→「文件」，选择这个安装包。
   排除项会让 Defender 永远信任这个文件，**只在按第 5 节校验过 SHA-256 之后再做**。

第三方杀毒软件（火绒、360、卡巴斯基等）：打开它的「隔离区 / 恢复区」，找到 `Pilot-…-setup.exe`
选「恢复」并加入信任。各家的菜单名不同，找「隔离」或「信任」即可。

## 4. 校验文件没有被改过（可选，推荐）

官网下载区的「复制 SHA-256」按钮会把当前版本的哈希复制到剪贴板；也可以直接读发布清单：
<https://download.medpilot.cc/pilot/latest.json>（`sha256` 字段）。

PowerShell 一条命令算出来并和清单比对：

```powershell
$file = "$env:USERPROFILE\Downloads\Pilot-2.7.0-x64-setup.exe"
(Get-FileHash -Algorithm SHA256 $file).Hash.ToLower()
(Invoke-RestMethod https://download.medpilot.cc/pilot/latest.json).sha256
```

两行输出完全一致，说明文件就是官方发布的那一份；不一致就不要运行，重新从官网下载。

## 5. 安装、升级与卸载

- **安装**：第 2 节的向导走完即可；装在当前用户目录，不弹 UAC，不写系统目录。
- **升级**：应用内「检查更新」下载的新安装包同样是未签名包；如果更新时再次出现
  「Windows 已保护你的电脑」，处理方式和第 2 节一样（「更多信息」→「仍要运行」）。
- **卸载**：Windows「设置」→「应用」→「已安装的应用」→ 找到 Pilot →「卸载」。

## 6. 什么时候不需要这些步骤

等我们接入一条代码签名通道并发版带签名后，SmartScreen 提醒会消失，本文的 1–3 节只剩
「校验 SHA-256」还有用。**暂时不签名**，所以推广素材和问答里一律承认
「Windows 安装包未签名，首次运行需点『更多信息』→『仍要运行』」，不要写成「已上架商店」
「已通过 SmartScreen」或「双击无提示」。

## 7. 遇到本文没覆盖的情况

到 GitHub 提 Issue：<https://github.com/yunjianmanbu/pilot/issues>（有「问题报告」和「功能建议」
两种模板）；想先问一句或讨论用法，去 <https://github.com/yunjianmanbu/pilot/discussions>。
安全问题不要开公开 issue，按 `SECURITY.md` 的私下渠道报告。

---

## English quick steps (Windows, unsigned build)

The Windows installer is **not code signed for now**. SmartScreen will warn once; nothing is broken
and you do not need to disable any security feature.

1. **Browser blocked the download** — Edge: open the Downloads list (Ctrl+J), click "···" on
   `Pilot-2.7.0-x64-setup.exe`, choose Keep → Keep anyway. Chrome: click Keep (or "Keep dangerous
   file" / "···" → Keep).
2. **"Windows protected your PC"** — click **More info**, then **Run anyway**. The installer is a
   normal wizard, never asks for UAC / administrator rights and installs into your own user folder
   (`%LOCALAPPDATA%\Programs\Pilot`).
3. **The file vanished after download** — antivirus quarantined it. Open Windows Security → Virus &
   threat protection → Protection history, find the item, choose Restore (or Allow on device). If
   Allow is greyed out, add the installer file under Exclusions — only after step 4.
4. **Verify the hash** (PowerShell):
   `(Get-FileHash -Algorithm SHA256 "$env:USERPROFILE\Downloads\Pilot-2.7.0-x64-setup.exe").Hash.ToLower()`
   must equal the `sha256` field in <https://download.medpilot.cc/pilot/latest.json> (or the copy
   button on the download page).
5. **Upgrade / uninstall** — an in-app update may show the same SmartScreen prompt; handle it the
   same way. Uninstall from Settings → Apps → Installed apps → Pilot.

macOS 2.7.0 is signed with a Developer ID and notarised by Apple, so it opens on double-click.
Linux is still 2.6.0 (AppImage, run `chmod +x` once before the first launch).

---

Powered by Pilot
