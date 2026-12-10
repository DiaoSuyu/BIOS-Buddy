# BIOS Buddy

给 BIOS / 固件日常工作用的 VS Code 扩展：版本号维护、编译脚本、SVN 与 Git 操作，外加五个离线小工具
—— **GUID Assistant**、**COM Assistant**、**Binary Editor**、**Text Comparer**、**Comment Assistant**。全程不联网，
内网机器、保密机房都能直接用。

## 侧边栏

```
BIOS Buddy
├─ BIOS Current Info      版本文件，以及从里面读出来的字段
├─ BIOS Build Action      Formal / Test 版本行 + 一条或多条编译行
├─ SVN Operation
├─ Git Operation
└─ Tools                  Comment Assistant · GUID Assistant · COM Assistant · Text Comparer · Binary Editor
```

- **版本行**（Formal / Test）只改版本字段，改之前先给 diff，不会触发编译。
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
点击工具行的齿轮，可修改以下设置：

- `biosBuddy.commentLcfcAdd` / `commentLcfcModify` / `commentLcfcRemove`：三类 LCFC 内容，不含 `//>>` / `//<<`。
- `biosBuddy.commentProjectName`：Project 名字。
- `biosBuddy.commentProjectCounter`：手动设定的计数，保存后持续使用，直到再次手动修改。

默认保存到用户设置；如果工作区或文件夹已有对应覆盖值，则更新该覆盖值。

**查 Config / Option 的值** —— 选中名字按 `Alt+B`（或在 `.def` 里右键），只查这一个：直接跳到编译生成的
那个 `#define`（`Build/.../SCT/<文件名>.h`，没有就退到 `Config.env` / `Project.env` / `.conv`），状态栏显示值。

## 快速上手

1. 点左侧活动栏的 BIOS Buddy 图标。
2. 在 **BIOS Current Info** 第一行点齿轮选版本文件。
3. 在编译行点齿轮选编译脚本；要并行维护多个配置就按 `+` 再加。
4. 用 **Formal** / **Test** 跳版本，然后点编译行开始编译。

## 设置

`biosBuddy.svnCleanRemoveIgnored` · `biosBuddy.gitPullMode` · `biosBuddy.gitUpdateSubmodules` ·
`biosBuddy.confirmDestructive` —— 都有默认值，在设置里改。

自己加的行存在 `.vscode/settings.json`，可以评审、可以共享。

---

VS Code 1.85 及以上。COM Assistant 只支持 Windows（依赖 `System.IO.Ports`）。
