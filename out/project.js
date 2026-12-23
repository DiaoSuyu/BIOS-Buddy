"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.ProjectSettings = void 0;
exports.projectName = projectName;
exports.namedFolders = namedFolders;
exports.projectFiles = projectFiles;
const vscode = __importStar(require("vscode"));
const path = __importStar(require("path"));
const fs_1 = require("fs");
const settingsPanel_1 = require("./settingsPanel");
const folderKey = 'biosBuddy.selectedProjectFolder';
const config = () => vscode.workspace.getConfiguration('biosBuddy');
const workspace = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
const validName = (name) => !/[<>:"/\\|?*\x00-\x1f]/.test(name) && !/[. ]$/.test(name);
function projectName() {
    return config().get('projectName', '').trim();
}
async function entries(dir) {
    try {
        return await fs_1.promises.readdir(dir, { withFileTypes: true });
    }
    catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes(error.code ?? ''))
            return [];
        throw error;
    }
}
// Only inspect the grouping level. Do not traverse unrelated projects or
// accept partial names such as MTL30 for MTL3.
async function namedFolders(parent, name) {
    if (!name || !validName(name))
        return [];
    const groups = (await entries(parent)).filter(e => e.isDirectory() && !e.name.startsWith('.'));
    const matches = [];
    for (const group of groups) {
        const dir = path.join(parent, group.name);
        for (const entry of await entries(dir)) {
            if (entry.isDirectory() && entry.name.toLowerCase() === name.toLowerCase())
                matches.push(path.join(dir, entry.name));
        }
    }
    return matches.sort();
}
async function projectFiles(roots, pattern, token) {
    const queue = [...roots], files = [];
    // Build output is often excluded by VS Code. Skip symlinks and bound I/O.
    for (let i = 0; i < queue.length;) {
        if (token?.isCancellationRequested)
            return [];
        const batch = queue.slice(i, i + 16);
        i += batch.length;
        await Promise.all(batch.map(async (dir) => {
            for (const entry of await entries(dir)) {
                if (entry.isDirectory() && !['.git', '.svn', 'node_modules'].includes(entry.name))
                    queue.push(path.join(dir, entry.name));
                else if (entry.isFile() && pattern.test(entry.name))
                    files.push(path.join(dir, entry.name));
            }
        }));
    }
    return files.sort();
}
async function isDirectory(dir) {
    try {
        return (await fs_1.promises.lstat(dir)).isDirectory();
    }
    catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes(error.code ?? ''))
            return false;
        throw error;
    }
}
async function projectFolders(root, name, token) {
    if (!name || !validName(name))
        return [];
    const parent = path.join(root, 'Phoenix', 'Projects');
    const groups = (await entries(parent)).filter(e => e.isDirectory() && !e.name.startsWith('.'));
    const dirs = [];
    // Probe the exact path on Windows instead of listing every project in each group.
    for (let i = 0; i < groups.length; i += 16) {
        if (token?.isCancellationRequested)
            return [];
        await Promise.all(groups.slice(i, i + 16).map(async (group) => {
            const base = path.join(parent, group.name);
            const actual = process.platform === 'win32' ? name :
                (await entries(base)).find(e => e.isDirectory() && e.name.toLowerCase() === name.toLowerCase())?.name;
            if (!actual)
                return;
            const dir = path.join(base, actual, '000');
            if (await isDirectory(dir))
                dirs.push(dir);
        }));
    }
    return dirs.sort();
}
async function versionFiles(dir, configured, token) {
    const direct = path.join(dir, 'BiosVersion.def');
    const candidates = [direct];
    // A previously selected nested file is reusable only inside this project.
    const rel = path.relative(dir, configured);
    if (!path.isAbsolute(rel) && !rel.startsWith('..' + path.sep) &&
        /^BiosVersion\.def$/i.test(path.basename(rel)) && configured !== direct)
        candidates.push(configured);
    for (const file of candidates) {
        if (token.isCancellationRequested)
            return [];
        try {
            if ((await fs_1.promises.lstat(file)).isFile())
                return [file];
        }
        catch (error) {
            if (!['ENOENT', 'ENOTDIR'].includes(error.code ?? ''))
                throw error;
        }
    }
    if (token.isCancellationRequested)
        return [];
    // Delegate nested lookup to VS Code, scoped to the selected project's 000 folder.
    const pattern = '**/[Bb][Ii][Oo][Ss][Vv][Ee][Rr][Ss][Ii][Oo][Nn].[Dd][Ee][Ff]';
    const hits = await vscode.workspace.findFiles(new vscode.RelativePattern(dir, pattern), '**/{.git,.svn,node_modules}/**', undefined, token);
    const files = hits.map(uri => uri.fsPath).sort();
    const top = files.find(file => path.dirname(file) === dir);
    return top ? [top] : files;
}
class ProjectSettings {
    constructor(context, mirror) {
        this.context = context;
        this.mirror = mirror;
        this.updatingName = false;
    }
    async knownFolder(root, name) {
        if (!name || !validName(name))
            return;
        const parent = path.join(root, 'Phoenix', 'Projects');
        const saved = this.context.workspaceState.get(folderKey);
        const def = config().get('defFile', '').replace('${workspaceFolder}', root);
        for (const candidate of [saved, def]) {
            if (!candidate)
                continue;
            const [group, project, variant] = path.relative(parent, path.resolve(root, candidate)).split(path.sep);
            if (!group || group.startsWith('.') || path.isAbsolute(group) ||
                project?.toLowerCase() !== name.toLowerCase() || variant !== '000')
                continue;
            const folder = path.join(parent, group, project, variant);
            if (await isDirectory(folder))
                return folder;
        }
    }
    async currentFolder() {
        const root = workspace(), name = projectName();
        if (!root || !name)
            return;
        const known = await this.knownFolder(root, name);
        if (known)
            return known;
        const folders = await projectFolders(root, name);
        return folders.length === 1 ? folders[0] : undefined;
    }
    async defaultFolder() {
        try {
            const dir = await this.currentFolder();
            if (dir)
                return vscode.Uri.file(dir);
        }
        catch (error) {
            console.warn('BIOS Buddy could not read the project folder', error);
        }
        return undefined;
    }
    async configure() {
        (0, settingsPanel_1.openSettingsPanel)(this.context, name => this.saveName(name), () => this.findVersion(), this.mirror);
    }
    async saveName(input) {
        const name = input.trim();
        if (!validName(name))
            throw new Error('Enter a project name without a path.');
        if (name === projectName())
            return false;
        this.search?.cancel();
        // The panel starts one interactive lookup after the settings have been saved.
        this.updatingName = true;
        try {
            await config().update('projectName', name, vscode.ConfigurationTarget.Workspace);
            this.mirror();
        }
        finally {
            this.updatingName = false;
        }
        return !!name;
    }
    findVersion() {
        if (!projectName())
            return;
        void vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification, cancellable: true,
            title: 'BIOS Buddy: Finding BiosVersion.def for ' + projectName(),
        }, (_progress, token) => this.apply(token));
    }
    // No progress token means a silent refresh from startup or external settings.
    async apply(progress) {
        if (this.updatingName)
            return;
        this.search?.cancel();
        const root = workspace(), name = projectName();
        if (!root || !name || !validName(name))
            return;
        const original = config().get('defFile', '');
        const source = this.search = new vscode.CancellationTokenSource();
        const cancel = progress?.onCancellationRequested(() => source.cancel());
        const token = source.token;
        const stale = () => token.isCancellationRequested || workspace() !== root || projectName() !== name ||
            config().get('defFile', '') !== original;
        try {
            const known = await this.knownFolder(root, name);
            if (stale())
                return;
            const folders = known ? [known] : await projectFolders(root, name, token);
            if (stale())
                return;
            let dir = folders[0];
            if (folders.length > 1) {
                if (!progress)
                    return;
                const choice = await vscode.window.showQuickPick(folders.map(folder => ({ label: path.relative(root, folder), folder })), { title: 'Choose the project folder for ' + name, ignoreFocusOut: true }, token);
                if (!choice || stale())
                    return;
                dir = choice.folder;
            }
            const configured = path.resolve(root, original.replace('${workspaceFolder}', root));
            const files = dir ? await versionFiles(dir, configured, token) : [];
            if (stale())
                return;
            let version = files[0];
            if (files.length > 1) {
                if (!progress)
                    return;
                const choice = await vscode.window.showQuickPick(files.map(file => ({ label: path.relative(root, file), file })), { title: 'Choose the BIOS version file for ' + name, ignoreFocusOut: true }, token);
                if (!choice || stale())
                    return;
                version = choice.file;
            }
            if (this.context.workspaceState.get(folderKey) !== dir)
                await this.context.workspaceState.update(folderKey, dir);
            if (stale())
                return;
            if (version) {
                const value = '${workspaceFolder}/' + path.relative(root, version).split(path.sep).join('/');
                if (original !== value) {
                    await config().update('defFile', value, vscode.ConfigurationTarget.Workspace);
                    this.mirror();
                }
                if (progress && !token.isCancellationRequested)
                    void vscode.window.showInformationMessage('BIOS Buddy: ' + name + ' — ' + path.relative(root, version));
            }
            else if (progress) {
                void vscode.window.showWarningMessage('BIOS Buddy: ' + (dir ? 'BiosVersion.def' : 'Project folder') +
                    ' not found for ' + name + '. The current BIOS version file and build scripts are unchanged.');
            }
        }
        catch (error) {
            if (!token.isCancellationRequested)
                void vscode.window.showErrorMessage('BIOS Buddy: Could not find the version file. ' + error.message);
        }
        finally {
            if (this.search === source)
                this.search = undefined;
            cancel?.dispose();
            source.dispose();
        }
    }
}
exports.ProjectSettings = ProjectSettings;
//# sourceMappingURL=project.js.map