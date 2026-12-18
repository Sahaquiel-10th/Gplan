# 小象电脑助手

## 员工从网页安装

1. 登录自己的小象工作台，打开「电脑执行」。旧版桌面快捷方式仍可打开网页。账号、设备令牌及上游密钥不会写入启动器。
2. **Mac 内部试用版**支持 macOS 13.5 及以上的 Apple 芯片设备。点「下载 Mac 启动器」，解压后打开「小象电脑助手」，核对授权说明，自选登录启动。**Windows 11 x64** 需要支持 MXC，下载完整版后双击 EXE 文件。试点包没有发行签名，Mac 版没有苹果公证。若系统拦截，请联系管理员审核，不要关闭安全检查。
3. 在自动打开的工作台中核对账号、电脑名和工作目录，确认绑定。网页未打开时，可在「管理电脑」手动输入本机显示的十位配对码。十分钟有效，请勿转发。Mac 首次确认后会自动下载约 190 MB 的组件，校验完毕并收到助手心跳后才能发任务。网络中断可以重新打开启动器重试，已确认的绑定会保留。启动器常驻副本在当前用户的「应用程序」中，日常在网页操作。
4. Windows 将文件副本放入 `%USERPROFILE%\Xiaoxiang-Work`，Mac 放入 `~/小象工作`。每轮核对任务、模型和目录再授权。允许后任务能在该目录内读写和删除文件。停止不会自动恢复已修改文件。
5. 更新前请结束正在执行的任务，在「管理电脑」下载新版并重新运行。更新保留原有绑定和工作目录。卸载前先在网页解除绑定，Windows 从设置的「已安装的应用」移除，Mac 打开助手点「卸载助手」。工作文件夹保留。更换使用人请使用独立的系统账号。

## 发布安装包

在隔离的打包目录准备包含 Node.js 24.24.0、Codex CLI 0.179.0 原生平台包、配套资源及许可证的 runtime 目录。运行脚本前同步修改 `agent.mjs` 内的版本。Mac 构建需要 Xcode 命令行工具。Windows 参见[构建说明](installer/windows/README.md)。

```bash
node installer/windows/build.mjs "$WIN_RUNTIME" "$OUT/Xiaoxiang-Setup-win32-x64.exe" 1.0.0
python3 installer/macos/pack-runtime.py "$MAC_RUNTIME" "$OUT/Xiaoxiang-Runtime-darwin-arm64.zip"
bash installer/macos/build.sh "$OUT"
bash installer/macos/verify.sh "$OUT" --internal
```

Mac 1.1.1 延续 ONE 的本机准备流程，运行组件仍使用 1.1.0。已有完整缓存时不重复下载。启动器和运行组件的版本分别记录在发布清单的 `version` 和 `runtimeVersion` 中。

启动器在原位置、复制前后均会校验签名和封存的资源。访达可能在应用包根目录添加 `kHasBundle` 标记。只允许这一种已知的 32 字节标记，兼容检查仍会拒绝资源叉、异常文件、链接及内容变更。检查既不改写应用，也不修改系统安全设置。运行组件继续按原有策略校验。

启动器内置唯一受信服务地址、版本、运行组件包长度和 SHA-256、解压内容哈希及厂商签名要求。更新组件后应核对 `pack-runtime.py` 输出并同步 `ManagedRuntime.swift`。版本、地址和校验值都包含在启动器代码签名中。构建机可用 `APPLE_APPLICATION_IDENTITY` 指定签名身份。内部模式允许记录分发评估失败并继续做隔离测试，不修改任何系统策略。面向常规下载需补齐 Developer ID 签名、公证和浏览器下载验收，运行不带 `--internal` 的验收命令。

工作台用户下载启动器，运行组件接口只接受已绑定且账号仍有效的 Mac 设备令牌。两者都校验成功才展示 Mac 下载按钮。按最终文件更新 `server/computerInstallers.json` 的版本、字节数和 SHA-256。先将对应版本文件从暂存目录原子发布到应用私有目录 `data/computer/installers/<版本>/`，再发布应用代码。旧版文件留作回滚。不得把企业凭证放入下载文件。

## 可选的受管设备预置

以下流程仅供拥有终端管理系统的组织使用。自助安装无需设置共享令牌。


1. 先在小象服务端配置 `COMPUTER_ENROLLMENT_KEY`，使用至少 32 位的随机值。给试点公司开启一个已验证支持 Responses 流式工具调用的执行模型。工作台必须能通过 HTTPS 访问，网络需允许设备向该站点发起 HTTPS 请求，设备无需开放入站端口。
2. 把本目录三个运行文件 `agent.mjs`、`config.mjs`、`codex.mjs` 与 `deploy/` 放到管理员维护、员工只读的固定目录中。将经过 IT 校验的 Node 22.18+、Codex CLI 原生可执行文件及其随附组件放入同级 `runtime/` 或显式配置路径。默认路径为 `runtime/node` 和 `runtime/bin/codex`，Windows 两者都带 `.exe`。Codex CLI 0.179.0 的目录结构还需要保留完整的 `runtime/codex-resources/` 和 `runtime/codex-package.json`。不要指向 npm 的 .cmd 包装脚本。发布包应按组织要求签名，遵守所含依赖的分发许可。仓库不附第三方二进制。
3. 在受管设备上以目标员工的普通登录用户运行预置脚本。用管理平台的受保护变量仅向本次预置进程注入相同的 `COMPUTER_ENROLLMENT_KEY`。不要写进命令行、日志、软件包、登录启动项或员工环境变量。首次登记获得设备令牌，后续启动不再使用入网令牌。用户会话进程仍可能在登记时看到共享值，建议按部署批次轮换。上游模型密钥始终在服务器。
4. 预置完成时的联网和登录身份是必要条件。机器、浏览器和小象账号均应一人一用。每位员工使用独立的系统账号和专用工作目录。不要用管理员、SYSTEM 或 root 运行助手。

### Windows

在企业受管的 Windows PowerShell 中运行下列命令，替换示例服务器和路径。

```powershell
.\deploy\Windows.ps1 -Server https://workbench.example.com -Node 'C:\Program Files\Xiaoxiang\runtime\node.exe' -Codex 'C:\Program Files\Xiaoxiang\runtime\bin\codex.exe'
```

- 默认使用 `%USERPROFILE%\Xiaoxiang-Work`，可通过 `-Folder` 指定单独的本地文件夹。状态存放在 `%LOCALAPPDATA%\XiaoxiangAssistant\device`。脚本为当前用户创建登录启动项和开始菜单的「小象电脑助手配对码」。
- 默认使用 MXC。需要支持该隔离方式的 Windows 11 设备。若组织使用 `-Sandbox elevated`，请 IT 按 [Windows 沙箱官方说明](https://learn.chatgpt.com/docs/windows/windows-sandbox) 预先为该员工配置增强沙箱，`--codex-home` 应对应上面状态目录下的 `codex` 子目录。不要降级为无沙箱模式。预置脚本本身不会请求提升权限。
- 请在实际机型测试组织的签名、PowerShell 执行政策、桌面提示和只读隔离。脚本未在 Windows 真机验收。

### macOS

```bash
XX_NODE=/opt/xiaoxiang/runtime/node XX_CODEX=/opt/xiaoxiang/runtime/bin/codex \
  /bin/bash deploy/macos.sh https://workbench.example.com
```

- 默认工作目录为 `~/小象工作`，可通过 `XX_FOLDER` 指定。状态位于 `~/Library/Application Support/XiaoxiangAssistant/device`。脚本配置用户 LaunchAgent 和「应用程序」中的 `小象电脑助手配对码.command`。组织应通过管理平台预置必要的签名和系统权限。
- 仅做过脚本语法、plist 格式和助手运行逻辑测试，未在本次开发中设置登录项或变更本机系统配置。

## 受管设备的使用与回收

1. 首次弹出本机配对码后，登录自己的工作台并在「电脑执行」中输入。配对码 10 分钟有效，不要转发。已过期可打开本机的「小象电脑助手配对码」重新获取。
2. 把待处理文件副本放进网页显示的工作文件夹，保留原文件。每轮先查看设备、目录和任务内容，再允许执行一次。允许后，本轮可以在该目录内读、改、删除文件。停止操作不会撤销已完成的改动。
3. 工作台可撤销配对。设备或账号已失效时助手停止接单，不自动入网。管理员确认旧设备已撤销、旧助手已退出后，使用新的 Windows `-Profile device2` 或 macOS `XX_PROFILE=device2` 重新预置。更换员工时必须切换系统账号和工作文件夹。
4. 回收时先在网页撤销设备，再以同一用户运行 `.\deploy\Windows.ps1 -Mode Remove` 或 `/bin/bash deploy/macos.sh --remove`。Windows 脚本删除两个快捷方式，已运行进程在收到撤销答复后自行退出。macOS 同时卸载当前用户 LaunchAgent。工作文件和本地状态不会自动删除，按组织保留政策妥善处理。

## 运行与隔离边界

- 参考 ONE 的 stdio App Server 交互和自定义 Responses 网关。原始要求只提交一次。设备令牌只用于管理接口，进程级模型凭证仅限当轮。任务使用同一设备独立的 CODEX_HOME，续接时核对线程、工作目录、模型提供方和权限配置。每轮在状态目录下的 `codex/attempt-*` 新建私有临时目录，并设置 `TMPDIR`、`TEMP`、`TMP`。本轮结束时尝试删除。沙箱不会通过临时目录规则为系统全局临时区添加写入权限。不会切换员工个人 Codex 的 API。
- 命令沙箱只开放专用工作目录、独立临时目录和所需平台运行时。禁用网络、项目钩子、插件、登录 shell、模型联网搜索和额外授权。项目根目录出现 .codex 或 .agents 时会停止执行。依赖 Codex 的命名权限配置与 App Server 协议，版本不支持或不返回隔离证明时拒绝任务。部署前请用拟分发版本在实际系统跑通验收。
- 本机执行仍会把必要的输入、工具输出和模型上下文传给小象网关及其模型供应商。网页接收助手回复、命令摘要、工作目录和有变化的文件相对路径。不要把敏感数据、密钥、网盘目录或未经授权的材料放入工作目录。助手不能操作任意桌面窗口、鼠标和键盘。
- 文件回执只比较任务前后普通文件的元信息，不读内容、不递归跟随软链接，最多 5 层子目录、1500 个目录项、50 份候选成果。隐藏文件、链接和 Office 临时文件不列出。并发手动改动也可能出现在清单中。正常结束不保证业务结果正确，请核对实际文件。
- 任务运行中约每 0.5 秒检查停止信号，空闲约 5 秒。连续离线 30 秒会尝试中断，失联期间不能保证即时停止。中断无法确认时回传失败。任务标识和上次待确认的批次写在状态目录，重启只补发回执，不重放执行。
- 本机状态包括登录凭证、任务会话和可能未确认的回执，须保护系统用户目录和磁盘。禁止将状态目录纳入工作目录或共享给其他用户。

## 不接真实模型的测试

从项目根目录运行。

```bash
node --test desktop-assistant/test/*.test.mjs
XIAOXIANG_TEST_CODEX="$(command -v codex)" node --test desktop-assistant/test/*.test.mjs
```

第二条在 macOS 上使用真实 Codex CLI 和临时目录，通过回环地址模拟模型流，验证命令、授权隔离、文件回执、会话续接、越界拒绝和中断。不使用生产凭证。测试模拟器的 shell 命令为 POSIX 语法，不作为 Windows 验收。

隔离联调入口为 `node desktop-assistant/agent.mjs --config /绝对路径/config.json --test-loopback`。测试模式只允许 `http://127.0.0.1:端口`，将一次配对码输出到控制台，无桌面弹窗。配置文件为 UTF-8 JSON，字段为 `server`、`name`、`folder`、`stateDir`、`codex`。后三项需使用独立的绝对路径。状态目录建议由程序新建，macOS 已有状态目录权限应为 0700。
