# BIOS Buddy

A VS Code extension for day-to-day BIOS / firmware work: version bumps, build scripts,
SVN & Git actions, and five offline tools — **GUID Assistant**, **COM Assistant**,
**Binary Editor**, **Text Comparer**, **Comment Assistant**. Nothing talks to the network, so it is safe on
locked-down machines.

[中文说明](README.zh-CN.md) · [使用指南（含截图）](docs/USAGE.md)

## Syntax highlighting

Open an `.asl` (ACPI ASL) or `.def` (BIOS DEF) file for theme-aware highlighting.
BIOS Buddy also extends VS Code's built-in Makefile highlighting for `.mak` files
with NMAKE directives, quoted values and constants. If you already mapped a file
extension to another language, use **Change Language Mode** to switch it.

## Sidebar

```
BIOS Buddy
├─ Project & Tools
│  ├─ BIOS Current Info      the version file, then the fields read from it
│  ├─ BIOS Build Action      Formal / Test version rows + one or more build rows
│  ├─ SVN Operation
│  ├─ Git Operation
│  └─ Tools                  Comment Assistant · GUID Assistant · COM Assistant · Text Comparer · Binary Editor
└─ Search Result
```

- **Version rows** preview Formal and Test changes before writing. Version numbers keep their original digit width, so `03` becomes `04`.
- **Build rows** run one script each; click to run, `+` on the group title adds another.
- **SVN / Git rows** run in the integrated terminal; hover for ▶ / ✎, right-click to rename or hide.
- The sidebar shows Git or SVN only when the first workspace folder is inside the corresponding working copy. After initializing a repository, click **Refresh** in the BIOS Buddy sidebar.
- Drag to reorder anything; `↺` in the view title bar restores the default order (your own rows stay).

## Tools

| Tool | What it does |
| --- | --- |
| **GUID Assistant** | Makes GUID **v4 / v7**; converts a pasted GUID into nine forms at once (D / N / B / P, C struct, `#define`, EFI byte order, raw hex, Base64). |
| **COM Assistant** | Serial console for boot logs: raw bytes, HEX view, timestamps, line endings, timed repeat, find / find-all, line numbers. |
| **Binary Editor** | Two-pane HEX editor: open or import, overwrite / insert bytes, byte diff with a jumpable list, save back to the source file. |
| **Text Comparer** | Side-by-side diff for `.def` / `.dsc` / logs: character-level marks, in-place editing, per-pane minimap, unified-diff export. |
| **Comment Assistant** | Wrap selected lines with LCFC or Project ADD / MODIFY / REMOVE markers. The gear edits LCFC content, the saved project name and the manually assigned counter. |

Select lines, then click **Tools > Comment Assistant** or use the editor context menu.
An empty selection wraps the current line; select one continuous block at a time.
Project comments use the local date (`yyyyMMdd`), your saved name and a counter padded
to at least six digits (default `000001`). Set the counter manually in Settings; your last
setting is saved and reused for every insertion until you change it. Configure your author
name and counter before using Project comments. If the name is missing, a notification offers an Open Settings button.
The gears in **Project & Tools** and **Comment Assistant** open the same panel. Edit the project name, comment author and counter together. Expand **LCFC templates** to edit the ADD, MODIFY and REMOVE text, then click **Save**.

## Project and comment settings

Click the gear in **Project & Tools** or run **BIOS Buddy: Project & Comment Settings**. Enter a project name such as `MTL3` and click **Save**. Saving a new project name starts a cancellable background search. **Find version file** repeats the search for the saved project without saving any pending edits. This workspace setting is independent of the comment author. BIOS Buddy looks for `BiosVersion.def` in `Phoenix/Projects/*/MTL3/000` and keeps the current version file if no match is found. The version file and build script pickers start in the project folder when available.

In any editor, place the cursor on `Option_SYSTEM_VIRTUAL_KEYBOARD` and press `Alt+B` or choose **Find Config/Option Value**. **Search Result** lists every match in `Build/*/MTL3/**/Config.env`. If no such file exists, it lists definitions such as `Option SYSTEM_VIRTUAL_KEYBOARD, 0` from the project's `.def` files. If the build files exist but the variable is missing, choose **Find in Project .def Files**. Click a value to open its source line. Clear the project name to restore the generated-header-first lookup.

## Find Actual Implementation (preview)

In a C or C++ file, place the cursor on a function, a Protocol or PPI member, or a GUID.
Right-click and choose **BIOS Buddy: Find Actual Implementation**. The editor menu
groups the available BIOS Buddy commands together.

- For UEFI Runtime Services such as `gRT->SetVariable`, the search follows writes to the same slot through `gRT`, `gST->RuntimeServices` or a typed system table. **Show binding** opens the assignment. Multiple drivers may replace a slot, so the results are source candidates.
- Choose **Show Results in Sidebar** to open **BIOS Buddy → Search Result**. You can also click the tree icon in the **Project & Tools** title bar or run **BIOS Buddy: Show Results in Sidebar** from the Command Palette. **BIOS Buddy: Reopen Last Search Results** opens the latest search in the picker.
- Click **Show binding** below a result to open the function pointer assignment or table entry. The sidebar keeps distinct binding sites for shared callbacks, including Protocol and PPI slots found by GUID. For a PEI wrapper that directly returns a service call, the link points to the underlying service table entry when it can be resolved.
- Macro definitions are shown separately from callable implementations. When an unambiguous
    forwarding macro leads to an eligible function body, that body is shown first. Conditional
    macro variants are not treated as active without preprocessor evidence.
- If no active build is configured, an indirect LibraryClass or Protocol match is a source
    candidate, not proof of what is linked or called on the device.
- Search routes ordinary functions, LibraryClass calls, Protocols and PEI PPIs by the evidence at the cursor. It uses VS Code file search and native Search where needed.
- For `Store->Read()`, the finder verifies the receiver declaration, header layout and function-table binding.
- Only BIOS Buddy is required. To optionally reuse Go to Definition (F12), enable `biosBuddy.implementation.useDefinitionProvider`. It is off by default.
- Protocol calls can also use pointer typedefs such as `EFI_FILE_HANDLE`, globals declared
  in included headers, or fields such as `Private->DiskIo`. The finder checks embedded
  tables, direct member assignments and copies made with `CopyMem` or `AllocateCopyPool`.
  Firmware calls exclude host-only test providers. When a driver delegates a callback
  to a library, results show candidate implementations from its INF library dependencies.
  Several drivers can install the same GUID. Source matches alone cannot establish
  which handle the firmware will use at runtime.
- For `(GetPpiPointer())->Read()`, the finder can follow a simple local getter's return
  type and its `LocatePpi` GUID to distinguish providers that expose the same member name.
- It follows direct arguments and lookups through `LocateProtocol`, `HandleProtocol`,
  `OpenProtocol` or `LocatePpi`. A caller in another source file in the consuming INF
  can supply the GUID. For a known GUID, only the paired interface is used, even
  when one install call registers several instances of the same type.
- For PPI and Protocol searches, place the cursor on a GUID symbol, macro or numeric field
  in a definition, or select a complete GUID string or C initializer. The finder compares
  all 128 bits across DEC entries, macros and C variables, including AutoGen.c. Conflicting
  values for one name are shown as definitions without guessing which platform is active.
- A member declaration prioritizes its bound function body over registration and lookup sites.
  To trace back to the GUID, start from the interface type, the
  table instance or a callback definition. The finder checks the table against the PPI
  descriptor or Protocol registration. Results include GUID definitions, lookup sites,
  the installed table, callback bodies and registration sites when available.
  Type a member name such as `TlsGetVersion` to find its implementation. Conditional
  entries are skipped when the active branch is unknown. Later slots keep their
  positions only when both branches have the same number of complete entries.
- The provider's INF links its registration, table and function body across source files.
  The finder checks `MODULE_TYPE` and compatible `[Sources]` architecture sections.
  Without INF ownership, PPI tables can only link to bodies in the same directory.
  Known DXE and SMM providers are excluded from PEI PPI results.
- For PEI and SMM service-table calls, the matching Core INF is stronger evidence than a
  same-named table in another module. The finder also follows a local PEI services pointer
  returned by `GetPeiServicesTablePointer()` when that assignment is unambiguous.
  Standalone MM source results do not prove runtime dispatch.
- A unique direct definition or PPI body can open immediately. For Protocols or multiple
  matches, choose a body or **Show binding**. If no match is verified, VS Code Search
  opens with the relevant symbol, GUID or type.

To resolve same-named library functions for a specific build, set
`biosBuddy.implementation.buildReport` to the active report inside the workspace.
Generate the report with `build -y <report> -Y LIBRARY`. The finder checks the caller INF,
architecture, selected LibraryClass instance and its source before preferring a body.
Without sufficient build evidence, the finder can list source bodies from INF-declared
providers of a matching LibraryClass, for example `IoLib` implementations of `MmioRead16`.
These are source candidates, not a claim that the current build linked one of them.
It does not infer runtime interface selection or complex macro expansion. Each source search checks up to 1,600 matching files,
up to 2 MiB each. Trusted local workspaces can use the editor's bundled ripgrep.
Repeated searches reuse GUID mappings and matching file paths for up to 60 seconds.
Source edits, file watcher events and changes to workspace folders or search exclusions
clear the cache. If a build directory is excluded from file watching, newly generated
GUIDs may take up to 60 seconds to appear.

## Quick start

1. Click the BIOS Buddy icon in the activity bar.
2. Set the project name in **Project & Comment Settings** or pick the version file in **BIOS Current Info**.
3. Pick a build script on the build row (gear); `+` adds more builds.
4. Bump with **Formal** / **Test**, then click a build row to compile.

## Settings

`biosBuddy.svnCleanRemoveIgnored` · `biosBuddy.gitPullMode` · `biosBuddy.gitUpdateSubmodules` ·
`biosBuddy.confirmDestructive` — all with sensible defaults, adjustable in Settings.

Rows you add live in `.vscode/settings.json`, so they can be reviewed and shared.

---

VS Code 1.85 or newer. COM Assistant is Windows-only (it uses `System.IO.Ports`).
