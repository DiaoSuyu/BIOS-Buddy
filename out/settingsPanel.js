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
exports.openSettingsPanel = openSettingsPanel;
const vscode = __importStar(require("vscode"));
const crypto_1 = require("crypto");
const webview_1 = require("./webview");
const commentKeys = ['commentProjectName', 'commentProjectCounter',
    'commentLcfcAdd', 'commentLcfcModify', 'commentLcfcRemove'];
let panel;
function openSettingsPanel(context, saveName, findVersion, mirror) {
    if (panel) {
        panel.reveal();
        return;
    }
    const root = vscode.workspace.workspaceFolders?.[0];
    const resource = vscode.window.activeTextEditor?.document.uri ?? root?.uri;
    const page = panel = vscode.window.createWebviewPanel('biosBuddySettings', 'Project & Comment Settings', vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] });
    const media = vscode.Uri.joinPath(context.extensionUri, 'media');
    const html = (0, webview_1.readWebviewHtml)(media, 'settings.html').replace(/__NONCE__/g, (0, crypto_1.randomBytes)(18).toString('hex'));
    const read = () => {
        const cfg = vscode.workspace.getConfiguration('biosBuddy', resource);
        return {
            projectName: vscode.workspace.getConfiguration('biosBuddy').get('projectName', ''),
            ...Object.fromEntries(commentKeys.map(key => [key, cfg.get(key)])),
        };
    };
    const send = (id) => page.webview.postMessage({
        type: 'load', values: read(), workspace: root?.name, id,
    });
    let saving = false;
    const ready = (0, webview_1.reloadIfBlank)(page, html);
    const listener = page.webview.onDidReceiveMessage(async (message) => {
        if (message?.type === 'ready') {
            ready();
            await send();
            return;
        }
        if (message?.type === 'findVersion') {
            findVersion();
            return;
        }
        if (message?.type !== 'save')
            return;
        const id = message.id;
        if (saving) {
            await page.webview.postMessage({ type: 'error', id, text: 'The previous save is still in progress.' });
            return;
        }
        saving = true;
        try {
            const changes = message.changes;
            const writes = [];
            const cfg = vscode.workspace.getConfiguration('biosBuddy', resource);
            for (const key of commentKeys) {
                if (!Object.prototype.hasOwnProperty.call(changes, key))
                    continue;
                const input = changes[key];
                if (typeof input !== 'string' || /[\r\n]/.test(input))
                    throw new Error('Use single-line values.');
                let value = input.trim();
                if (key === 'commentProjectCounter') {
                    if (!/^\d+$/.test(value) || Number(value) >= Number.MAX_SAFE_INTEGER)
                        throw new Error('Enter a whole number from 0 to 9007199254740990.');
                    value = Number(value);
                }
                else if (key !== 'commentProjectName' && !value) {
                    throw new Error('LCFC templates cannot be blank.');
                }
                // Preserve existing overrides. A personal author and counter
                // should not be written to a shared project by default.
                const scope = cfg.inspect(key);
                const target = scope?.workspaceFolderValue !== undefined ? vscode.ConfigurationTarget.WorkspaceFolder
                    : scope?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace
                        : vscode.ConfigurationTarget.Global;
                writes.push({ key, value, target });
            }
            let lookup = false;
            if (typeof changes.projectName === 'string') {
                if (!root)
                    throw new Error('Open a workspace folder to set the project name.');
                lookup = await saveName(changes.projectName);
            }
            for (const { key, value, target } of writes)
                await cfg.update(key, value, target);
            if (writes.some(w => w.target !== vscode.ConfigurationTarget.Global))
                mirror();
            if (panel === page)
                await send(id);
            if (lookup)
                findVersion();
        }
        catch (error) {
            if (panel === page)
                await page.webview.postMessage({ type: 'error', id, text: error.message });
        }
        finally {
            saving = false;
        }
    });
    const folders = vscode.workspace.onDidChangeWorkspaceFolders(() => page.dispose());
    page.onDidDispose(() => {
        ready();
        listener.dispose();
        folders.dispose();
        panel = undefined;
    });
    page.webview.html = html;
}
//# sourceMappingURL=settingsPanel.js.map