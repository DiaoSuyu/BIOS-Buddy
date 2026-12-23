import * as vscode from 'vscode';
import { randomBytes } from 'crypto';
import { readWebviewHtml, reloadIfBlank } from './webview';

const commentKeys = ['commentProjectName', 'commentProjectCounter',
    'commentLcfcAdd', 'commentLcfcModify', 'commentLcfcRemove'] as const;
let panel: vscode.WebviewPanel | undefined;

export function openSettingsPanel(context: vscode.ExtensionContext,
    saveName: (name: string) => Promise<boolean>, findVersion: () => void, mirror: () => void): void {
    if (panel) {
        panel.reveal();
        return;
    }
    const root = vscode.workspace.workspaceFolders?.[0];
    const resource = vscode.window.activeTextEditor?.document.uri ?? root?.uri;
    const page = panel = vscode.window.createWebviewPanel('biosBuddySettings',
        'Project & Comment Settings', vscode.ViewColumn.Active,
        {enableScripts: true, retainContextWhenHidden: true, localResourceRoots: []});
    const media = vscode.Uri.joinPath(context.extensionUri, 'media');
    const html = readWebviewHtml(media, 'settings.html').replace(/__NONCE__/g, randomBytes(18).toString('hex'));
    const read = () => {
        const cfg = vscode.workspace.getConfiguration('biosBuddy', resource);
        return {
            projectName: vscode.workspace.getConfiguration('biosBuddy').get<string>('projectName', ''),
            ...Object.fromEntries(commentKeys.map(key => [key, cfg.get(key)])),
        };
    };
    const send = (id?: number) => page.webview.postMessage({
        type: 'load', values: read(), workspace: root?.name, id,
    });
    let saving = false;
    const ready = reloadIfBlank(page, html);
    const listener = page.webview.onDidReceiveMessage(async message => {
        if (message?.type === 'ready') {
            ready();
            await send();
            return;
        }
        if (message?.type === 'findVersion') {
            findVersion();
            return;
        }
        if (message?.type !== 'save') return;
        const id = message.id;
        if (saving) {
            await page.webview.postMessage({type:'error', id, text:'The previous save is still in progress.'});
            return;
        }
        saving = true;
        try {
            const changes = message.changes;
            const writes: {key:string; value:string|number; target:vscode.ConfigurationTarget}[] = [];
            const cfg = vscode.workspace.getConfiguration('biosBuddy', resource);
            for (const key of commentKeys) {
                if (!Object.prototype.hasOwnProperty.call(changes, key)) continue;
                const input = changes[key];
                if (typeof input !== 'string' || /[\r\n]/.test(input)) throw new Error('Use single-line values.');
                let value: string|number = input.trim();
                if (key === 'commentProjectCounter') {
                    if (!/^\d+$/.test(value) || Number(value) >= Number.MAX_SAFE_INTEGER)
                        throw new Error('Enter a whole number from 0 to 9007199254740990.');
                    value = Number(value);
                } else if (key !== 'commentProjectName' && !value) {
                    throw new Error('LCFC templates cannot be blank.');
                }
                // Preserve existing overrides. A personal author and counter
                // should not be written to a shared project by default.
                const scope = cfg.inspect(key);
                const target = scope?.workspaceFolderValue !== undefined ? vscode.ConfigurationTarget.WorkspaceFolder
                    : scope?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace
                    : vscode.ConfigurationTarget.Global;
                writes.push({key, value, target});
            }
            let lookup = false;
            if (typeof changes.projectName === 'string') {
                if (!root) throw new Error('Open a workspace folder to set the project name.');
                lookup = await saveName(changes.projectName);
            }
            for (const {key,value,target} of writes) await cfg.update(key, value, target);
            if (writes.some(w => w.target !== vscode.ConfigurationTarget.Global)) mirror();
            if (panel === page) await send(id);
            if (lookup) findVersion();
        } catch (error) {
            if (panel === page) await page.webview.postMessage({type:'error', id, text:(error as Error).message});
        } finally { saving = false; }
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
