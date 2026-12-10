# BIOS Buddy 使用指南

- V 0.1.7

---

## 1. 侧边栏

点左边活动栏的 BIOS Buddy 图标就能打开。

![侧边栏](images/sidebar.png)

侧栏分组：

| 分组 | 里面是什么 |
| --- | --- |
| **BIOS Current Info** | 第一行选版本文件（齿轮），下面是从文件里读出来的字段和当前值 |
| **BIOS Build Action** | Formal / Test 两条改版本的行，加若干条编译行 |
| **SVN Operation** | 当前目录位于 SVN 工作副本中时显示，默认 Update 和 Clean & Revert |
| **Git Operation** | 当前目录位于 Git 工作区中时显示，默认 Update 和 Reset & Clean |
| **Tools** | GUID、COM、文本比较、二进制编辑，以及注释助手 |

**Comment Assistant（注释助手）**：选中连续多行后，点击 Tools 中的工具行或编辑器右键菜单，
选择 LCFC / Project 和 ADD / MODIFY / REMOVE。不选中时包住当前行；保留代码、缩进及换行。
LCFC 内容默认为 `ADD / MODIFY / REMOVE LCFC Customize for NEC`，首尾分别加 `//>> ` 和 `//<< `。
Project 生成 `//[-start-yyyyMMdd-NAME000001-add]//` 与对应的 `end` 标记，日期取本机当天日期。
未配置名字时提示“Please configure your name and counter in Settings first.”，点击“Open Settings”直接配置。计数仅手动设定，保存并重复使用上次设定值，不会自动加一。
工具行的齿轮可编辑三类 LCFC 内容、名字和计数（`biosBuddy.comment*` 设置）。

视图标题栏右边有三个按钮：

| 按钮 | 作用 |
| --- | --- |
| `⊟` / `⊞` | 全部折叠 / 展开 |
| `⟳` | 刷新。改过 `.def`、或者外部动过仓库，点一下重新读 |
| `↺` | 恢复默认行顺序。只恢复顺序，自己加的行、改过的命令都还在 |

所有行都能拖动排序，顺序存在 `.vscode/settings.json` 里。

## 2. 改版本和编译

- **Formal BIOS Version** / **Test BIOS Version**：按各自的字段集合改版本号。改之前会先弹一个 diff 让你确认，确认后才写文件。这两行不会触发编译。
- **编译行**：每条绑一个脚本，点一下就开始编译。脚本名就是行名。
- 鼠标移到 **BIOS Build Action** 标题上会出现 `＋`，可以再加一条编译行，或者右键某行改脚本、改参数、重命名。

## 3. SVN / Git

- 以第一个工作区文件夹为当前目录，向上查找仓库标记。因此打开仓库的子目录也能识别，同时支持 Git worktree 和子模块。新建仓库后，点侧栏的刷新按钮重新检测。
- 点行就直接在集成终端里执行，命令可以自己改。
- 鼠标移到行尾出现 `▶`（执行）和 `✎`（编辑命令）；右键能重命名、隐藏。
- 命令里写 `{root}` 会展开成仓库根目录。
- Clean / Reset 这类会删文件的操作，默认先问一句再动手（`biosBuddy.confirmDestructive`）。
- 跑 SVN Clean 之前会把 `.vscode` 备份一份，所以 `--remove-unversioned` 不会把 `settings.json` 一起删掉。

## 4. GUID Assistant

生成 GUID，或者把手上已有的 GUID 转成别的写法。

![GUID Assistant](images/guid-assistant.png)

**生成**：Count 选个数（1–200），Version 选 v4 或 v7，点 **Generate**。

**转换**：把 GUID 粘到 GUID input，一行一个，短横线、花括号、Base64 都认。

**输出九种写法**：D / N / B / P、C 结构体、UEFI `#define`、EFI 字节序数组、原始 hex、Base64。

两个复制按钮：

- **Copy formats**：复制光标那一行的 GUID 的九种格式。
- **Copy all GUIDs ×N**：把输入里所有 GUID 的九种格式一次复制走。

**v4 和 v7 怎么选**：v4 全随机，看不出时间也看不出机器，适合保持不透明的 ID；
v7 前 48 位是时间戳，字符串排序就是生成顺序，适合要排序、要进数据库主键的 ID。
面板里切换版本时，工具栏下面那行说明会跟着变。

## 5. COM Assistant

串口终端，主要用来看开机日志。

![COM Assistant](images/com-console.png)

1. **Port** 选串口，旁边的 `⟳` 重新枚举（插拔过板子要点一下）。
2. 设好 Baud / Data / Parity / Stop / Flow。
3. 点 **Connect**。

- **Reset board**：把 DTR / RTS 拉低 300 ms 再放开，等于按一下复位。板子只在开机那几秒说话，没输出先点这个。
- **View**：HEX 显示、每行加时间戳、自动滚动、自动换行、行号。
- **Log**：查找、查找全部、复制全部、存文件、清屏。
- **Send**：可以发文本或 HEX，EOL 选 CRLF / LF / CR，填了 `Repeat ms` 就按间隔循环发。

## 6. Binary Editor

### 单栏：改字节

![Binary Editor 单栏](images/be-single.png)

- 栏头的 **Open** 打开文件；**New** 按指定长度和填充值新建一个缓冲；**Resize** 改长度。
- 十六进制区或右边 ASCII 区都能直接输入。**Insert** 插字节，**Delete** 删选区。
- **Goto** 按偏移跳，**Find** 找字节序列，**Undo / Redo** 撤回。
- **HEX / DEC** 切换偏移和长度的进制。**Save** 写回原文件，**Save As** 另存。

### 双栏：比两个固件

![Binary Editor 双栏](images/be-dual.png)

**把两个固件放进来**（任选一种）：

| 做法 | 说明 |
| --- | --- |
| 右击两次 | 右击 A 固件 → **BIOS Buddy: Select Hex for Compare (A)**；再右击 B 固件 → **BIOS Buddy: Compare Hex with Selected (B)** |
| 同时选中两个 | 选中两个文件，右击 → **BIOS Buddy: Open in Binary Editor**，按顺序进 A / B |
| 拖进来 | 从资源管理器直接拖到面板：拖一个进空着的那一栏，拖两个分别进 A / B |
| 面板内打开 | 点 **Dual** 开第二栏，两栏栏头各点 **Open** |

> 单个文件右击 **BIOS Buddy: Open in Binary Editor** 是**单独编辑**：只留一栏，另一栏收起来（内容不丢，点 **Dual** 就回来）。

放好之后：

1. 点 **Compare**。
3. `◀` `1 / 5` `▶` 在差异之间跳，`⇄` 左右交换。
4. **Diff list** 展开底部清单：序号、起止偏移、字节数、A / B 两侧的值，点一行跳到那里。

在 A 栏点一个字节，B 栏同偏移的位置会出现紫色标记（B 栏的身份色）；反过来是蓝色。
只画线不改底色，所以落在红色差异字节上也看得见。

## 7. Text Comparer

两个文本文件并排比，`.def`、`.dsc`、日志都能用。

![Text Comparer](images/tc-compare.png)

**把两个文件放进来**（任选一种）：

| 做法 | 说明 |
| --- | --- |
| 右击两次 | 右击 A 文件 → **BIOS Buddy: Select Text for Compare (A)**；再右击 B 文件 → **BIOS Buddy: Compare Text with Selected (B)** |
| 拖进来 | 从资源管理器直接拖到面板：拖一个进空着的那一侧，拖两个分别进 A / B |
| 面板内打开 | 侧边栏 **Tools → Text Comparer** 打开面板，每栏栏头点 **Open**，或者用 **Import data…** 两个输入框分别粘文本 |

> 右击菜单里 BIOS Buddy 的项目集中在一个分隔块里，都带 **BIOS Buddy:** 前缀，其余是别的扩展或 VS Code 自带的。

- **Import data…** 左右两个框分别对应 A 和 B，各填各的，空着的那个框不动。
- 点 **Compare** 之后，删除的行标红、新增的行标绿，行号栏和右边缩略条同步标色。
- 两侧都载入文件才能比较；只放了一边就点 **Compare**，会提示先把另一边补上。
- `◀` `1 / 5` `▶` 在差异之间跳，**Diff list** 展开底部清单。
- 双击一行（或 `F2`）就地改，**Undo / Redo** 撤回。
- 对面没有对应行的那一侧，每行画一条细横线（浅色底 + 一条 rule），表示这行在那边不存在；横线不会像点或斜纹那样被看成字符。
- **Copy diff** 复制 unified diff，**Save diff…** 存文件。
- **Options** 里可以忽略空白、大小写、空行，或者自动换行。

## 8. 查某个 Config / Option 的值

改 `.def` 的时候经常要确认一个开关到底有没有真的开。实际生效的值在 `Build` 目录里，不用自己一层层翻：

1. 选中那个名字（`ACPI_OEM_REVISION`、`LENOVO_OKRCONFIG` 这种），或者把光标停在名字上，然后按 `Alt+B`（也可以右键 → **BIOS Buddy: Find Config/Option Value in Build**）。
2. 只会查**你选中的那一个**：直接跳到 `Build/.../SCT/NEC_Unique.h` 里对应的 `#define` 那一行并整行选中，状态栏显示 `名字 = 值 · 文件:行号`，比如 `OPTION_LENOVO_OKRCONFIG = 0`。
3. 值写在别处也能找到：先查这个 `.def` 自己的生成头，再查其它模块的生成头，然后是 `Project.h`、`Config.env` / `Project.env`（含同目录的 `.conv` / `.conf`），最后是 `Project.json`。同一个名字只认第一处命中的。
4. 只有同一个名字在**多个 build 目录**里都有值时，才会弹一个小列表让你选是哪个目录。

打开的是**这个 .def 自己的生成头文件**：`NEC_Unique.def` 对应 `Build/.../SCT/NEC_Unique.h`。

- 跳过去的是**预览标签**，不占标签位；原来的 `.def` 标签还在，点一下就能回去。
- 状态栏出现 `build is older than the .def`，说明生成头比 `.def` 旧，这份值还没重新编译过。
- 名字被 `//` 注释掉了、或者这次编译没带它，会退回去搜源码里的 `.def` / `.sdl`，告诉你它写在哪个文件的第几行。
- 右击资源管理器里的 `.def`，会先列出这个文件里的 `Config` / `Option` / `Set`，挑一个再查，不用先打开文件。
- 光标下没有名字时按 `Alt+B`，会弹一个输入框让你直接敲名字，不会列出全工程的值。

## 9. 设置

都在 `.vscode/settings.json`，前缀 `biosBuddy.`。常用的几个：

| 设置 | 默认 | 含义 |
| --- | --- | --- |
| `defFile` | 空 | 版本文件路径，支持 `${workspaceFolder}` |
| `buildBat` / `buildArgs` | 空 | 默认编译行的脚本和参数 |
| `buildRoot` | 空 | 编译输出目录，空则用 `<工作区>/Build`；查 Config / Option 的值时在这里找 |
| `svnCleanRemoveIgnored` | `true` | SVN Clean 时顺带删被忽略的文件（一般就是编译产物） |
| `gitPullMode` | `ff-only` | `ff-only` / `rebase` / `merge` |
| `gitUpdateSubmodules` | `false` | 是否连带更新和清理子模块 |
| `confirmDestructive` | `true` | 删文件前是否再确认一次 |

## 9. 常见问题

**关掉面板再打开，之前放进去的文件还在？**
在的，这是故意的：没点过「清空」就重开，两栏的文件和字节会原样回来，不用重新找一遍。
点过某一栏的「清空」，或者把那一栏的字节全删了，那一栏就不再被记住 —— 重开是空的。

**面板内容还是旧的？**
webview 只在新开时加载，关掉面板重新打开就行。

**「恢复默认顺序」会删掉我加的行吗？**
不会，它只是把顺序恢复成出厂状态。

**COM Assistant 打不开串口？**
它只在 Windows 上能用，另外确认端口没被别的串口工具占着。

**一定要联网吗？**
不用，五个工具都在本机运行。
