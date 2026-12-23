# BIOS Buddy

给 BIOS / 固件日常工作用的 VS Code 扩展：版本号维护、编译脚本、SVN 与 Git 操作，外加五个离线小工具
—— **GUID Assistant**、**COM Assistant**、**Binary Editor**、**Text Comparer**、**Comment Assistant**。全程不联网，
内网机器、保密机房都能直接用。

## 语法高亮

打开 `.asl`（ACPI ASL）或 `.def`（BIOS DEF）即可按当前主题高亮。
`.mak` 沿用 VS Code 内置的 Makefile 模式，增加 NMAKE 指令、带引号的值和常量高亮。
如果之前手动关联过其他语言，可通过右下角的语言模式切换。

## 侧边栏

```
BIOS Buddy
├─ Project & Tools
│  ├─ BIOS Current Info      版本文件，以及从里面读出来的字段
│  ├─ BIOS Build Action      Formal / Test 版本行 + 一条或多条编译行
│  ├─ SVN Operation
│  ├─ Git Operation
│  └─ Tools                  Comment Assistant · GUID Assistant · COM Assistant · Text Comparer · Binary Editor
└─ Search Result
```

- **版本行**（Formal / Test）先预览，再写入。版本号保留原有位数，例如 `03` 递增为 `04`。不会触发编译。
- **编译行**每条绑一个脚本，点一下就编译；组标题上的 `+` 再加一条。
- **SVN / Git 行**都发到集成终端里执行；悬停出现 ▶ / ✎，右键可重命名、隐藏。
- 侧栏根据第一个工作区文件夹所在的工作副本显示 Git 或 SVN。初始化仓库后，可点击 BIOS Buddy 侧栏的刷新按钮重新检测。
- 所有行都能拖动排序；拖乱了点视图标题栏的 `↺` 恢复默认顺序（自己加的行不会丢）。

## 五个工具

| 工具 | 用途 |
| --- | --- |
| **GUID Assistant** | 生成 GUID **v4 / v7**；把粘进来的 GUID 一次翻成九种写法（D / N / B / P、C 结构体、`#define`、EFI 字节序、原始 hex、Base64）。 |
| **COM Assistant** | 串口控制台：原始字节、HEX 视图、时间戳、行尾符、定时重发、查找 / 查找全部、行号。 |
| **Binary Editor** | 双栏 HEX 编辑器：打开 / 导入、按字节覆盖或插入、字节级 diff + 可跳转差异清单、直接存回源文件。 |
| **Text Comparer** | `.def` / `.dsc` / 日志的并排比较：字符级标注、就地编辑、每栏差异小地图、unified diff 导出。 |
| **Comment Assistant** | 将选中行包入 LCFC 或 Project 的 ADD / MODIFY / REMOVE 注释，支持编辑内容、保存名字和手动设定计数。 |

选中连续多行，点击 **Tools > Comment Assistant**（或编辑器右键菜单），再选择格式和操作类型。
未选中时处理光标所在行，保留原有代码、缩进和换行。Project 日期使用本机当天日期 `yyyyMMdd`；
名字请先在 Setting 中配置并保存，计数默认 `000001`，至少六位。计数仅手动修改，保存并重复使用上次设定值，插入注释不会自动加一。
**Project & Tools** 和 **Comment Assistant** 的齿轮打开同一页。可一起编辑项目名、注释署名和计数。展开 **LCFC templates** 修改三种模板，点击 **Save** 保存。

- `biosBuddy.commentLcfcAdd` / `commentLcfcModify` / `commentLcfcRemove`：三类 LCFC 内容，不含 `//>>` / `//<<`。
- `biosBuddy.commentProjectName`：注释署名。
- `biosBuddy.commentProjectCounter`：手动设定的计数，保存后持续使用，直到再次手动修改。

注释默认保存到用户设置。如果工作区或文件夹已有对应覆盖值，则更新该覆盖值。

## 项目与注释设置

点击 **Project & Tools** 标题栏的齿轮，在 **Project & Comment Settings** 中输入 `MTL3` 等项目名并点击 **Save**。保存新项目名后会在后台查找版本文件，可在进度通知中取消。点击 **Find version file** 可重新查找已保存的项目，未保存的修改会保留在表单中。项目名按工作区保存，与注释助手中的名字独立。插件匹配 `Phoenix/Projects/*/MTL3/000`，查找 `BiosVersion.def`。未找到时保留已有版本文件设置。版本文件和编译脚本的选择窗口优先从项目目录打开。

在任意代码文件中将光标放到 `Option_SYSTEM_VIRTUAL_KEYBOARD` 上，按 `Alt+B` 或右键选择 **Find Config/Option Value**。插件先查 `Build/*/MTL3/**/Config.env`。没有该文件时，列出项目目录所有 `.def` 中的匹配定义，例如 `Option SYSTEM_VIRTUAL_KEYBOARD, 0`。如果编译文件存在但没有这个变量，可点击 **Find in Project .def Files**。点击 **Search Result** 中的值可跳到对应行。清空项目名后恢复原有的生成头文件优先查找方式。

## 快速上手

1. 点左侧活动栏的 BIOS Buddy 图标。
2. 在 **Project & Comment Settings** 输入项目名，或在 **BIOS Current Info** 第一行点齿轮手动选版本文件。
3. 在编译行点齿轮选编译脚本；要并行维护多个配置就按 `+` 再加。
4. 用 **Formal** / **Test** 跳版本，然后点编译行开始编译。

## 设置

`biosBuddy.svnCleanRemoveIgnored` · `biosBuddy.gitPullMode` · `biosBuddy.gitUpdateSubmodules` ·
`biosBuddy.confirmDestructive` —— 都有默认值，在设置里改。

自己加的行存在 `.vscode/settings.json`，可以评审、可以共享。

---

VS Code 1.85 及以上。COM Assistant 只支持 Windows（依赖 `System.IO.Ports`）。

## 查找函数实现（预览）

在 C/C++ 文件中，把光标放在函数、Protocol/PPI 成员或 GUID 上，右键选择 **BIOS Buddy: Find Actual Implementation**。

- 对于 `gRT->SetVariable` 等 UEFI 运行时服务，插件会查找通过 `gRT`、`gST->RuntimeServices` 或已声明类型的系统表写入同一成员的位置。点击 **Show binding** 可跳到赋值行。多个驱动可能先后改写同一成员，结果按源码候选显示。
- 选择 **Show Results in Sidebar** 可展开 **BIOS Buddy → Search Result**。也可以点击 **Project & Tools** 标题栏的树形图标，或在命令面板运行 **BIOS Buddy: Show Results in Sidebar**。运行 **BIOS Buddy: Reopen Last Search Results** 可在弹出列表中重新查看最近一次查找结果。
- 点击结果下方的 **Show binding** 可跳到函数指针赋值或接口表条目。同一回调绑定在多个位置时，侧栏会分别列出，包括通过 GUID 找到的 Protocol 和 PPI 表项。对于直接返回 PEI 服务调用结果的封装函数，解析成功后可跳到对应的服务表条目。
- 宏定义与函数实现分开显示。明确的转发宏会优先显示可验证的目标函数体；无法确定预处理分支时，不把某个宏定义当作当前分支。
- 未配置活动构建时，通过间接 LibraryClass 或 Protocol 绑定找到的结果是源码候选，不等于确认固件实际链接或调用了它。
- 按调用类型分流：普通函数、库函数、Protocol 和 PEI PPI 只查各自的证据。需要收集文件或回退时使用 VS Code 的文件搜索和原生 Search。
- 对于 `Store->Read()`，核对接收者声明、头文件布局和接口表里绑定的函数。支持跨行调用和内联 `EFIAPI` 函数指针。
- 默认仅需 BIOS Buddy。如需辅助复用 VS Code 的「转到定义（F12）」，可主动开启 `biosBuddy.implementation.useDefinitionProvider`；不启用也能查找实现。
- Protocol 调用支持解析 `EFI_FILE_HANDLE` 等指针别名、头文件声明的全局接口和 `Private->DiskIo` 等结构体成员。查找会核对内嵌接口表、成员赋值及 `CopyMem`、`AllocateCopyPool` 复制的模板，排除仅供主机测试使用的提供方。驱动将回调交给库时，按其 INF 声明的库依赖列出候选实现。多个驱动可以注册相同的 GUID，仅凭源码无法确定运行时使用的设备句柄。
- 对于 `(GetPpiPointer())->Read()` 这类调用，可根据同一文件中简单 getter 的返回类型和 `LocatePpi` GUID 区分同名成员。
- 支持追踪 `LocateProtocol`、`HandleProtocol`、`OpenProtocol`、`LocatePpi` 的输出。调用者和被调函数在同一 INF 的不同源文件中时，也能根据直接传参追踪 GUID。一次安装多个 Protocol 时，按 GUID 和接口参数逐对匹配。
- 查找 PPI 和 Protocol 时，可将光标放在 GUID 变量、宏或定义中的数值上，也可以选中完整的 GUID 字符串或 C 初始化列表。插件按完整的 128 位数值关联 DEC 条目、宏和 C 变量（含 AutoGen.c）。同名符号有多个不同取值时，列出定义供核对。
- 从接口成员声明查找时，优先显示它绑定的函数体，注册点和查找位置不排在函数体前面。
- 从接口类型、接口表实例或回调函数定义反查 GUID 时，插件会核对接口表和 PPI 描述符或 Protocol 注册点。结果可包含 GUID 定义、获取接口的位置、注册点、接口表和成员函数体。在列表中输入 `TlsGetVersion` 可筛选对应实现。条件编译分支未确定时跳过分支内的条目，仅当各分支包含等量完整条目时，才按位置解析后续成员。
- 用提供方 INF 的 `MODULE_TYPE` 和 `[Sources]` 校验阶段、源文件归属及架构兼容性。注册点、接口表和函数体可分布在同一模块的不同文件中。PEI PPI 查找排除已知的 DXE、SMM 实现。缺少 INF 时，PPI 表只与同目录函数体配对。
- 查找 PEI 或 SMM 服务表时，优先根据对应 Core 的 INF 验证表和函数归属。对于没有重新赋值等歧义的局部指针，可以追踪 `GetPeiServicesTablePointer()` 返回的 PEI 服务表。Standalone MM 的源码结果不代表已确认当前构建的运行时分派。
- 唯一的直接函数定义或 PPI 实现可以直接打开。Protocol 或多条匹配时，可选择函数体或 **Show binding** 查看绑定位置。无法验证时，会打开 VS Code Search 并填入相关函数名、GUID 或类型。

本地可信工作区优先使用 VS Code 自带的 ripgrep，不可用时按时间预算逐文件扫描。每次源码搜索最多验证 1,600 个候选文件，单文件上限 2 MiB。可在工作区设置 `biosBuddy.implementation.buildReport`，指向当前构建的 Library Report（用 `build -y <报告路径> -Y LIBRARY` 生成）。查找同名库函数时，核对调用方 INF、架构、选中的库实例和函数体后再优先显示。没有可用的构建报告时，也能列出匹配 LibraryClass 的 INF 提供方及其函数体，例如 `IoLib` 的 `MmioRead16`。这些是源码候选，不代表当前构建一定链接了某一份。

重复查找可在 60 秒内复用 GUID 映射和候选文件路径。编辑源码、收到文件变更通知、更换工作区目录或调整搜索排除规则后，缓存会清空。如果构建目录被排除在文件监视范围之外，新生成的 GUID 可能需要最多 60 秒才会出现在结果中。
