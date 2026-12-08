import * as vscode from 'vscode';
import { CommentAction, CommentStyle, commentPair, lastSelectedLine, wrapComment } from './commentCore';

let busy = false;

function openCommentSettings(): Thenable<unknown> {
    const keys = ['commentProjectName', 'commentProjectCounter', 'commentLcfcAdd', 'commentLcfcModify', 'commentLcfcRemove'];
    return vscode.commands.executeCommand('workbench.action.openSettings', keys.map(key => `@id:biosBuddy.${key}`).join(' '));
}

export function registerCommentAssistant(context: vscode.ExtensionContext): void {
    context.subscriptions.push(
        vscode.commands.registerCommand('biosBuddy.commentAssistant', async () => {
            if (busy) return;
            busy = true;
            try { await wrapSelection(); }
            catch (error) { void vscode.window.showErrorMessage(`Comment Assistant: ${error instanceof Error ? error.message : String(error)}`); }
            finally { busy = false; }
        }),
        vscode.commands.registerCommand('biosBuddy.configureComments', openCommentSettings),
    );
}

async function wrapSelection(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const document = editor?.document;
    const selection = editor?.selection;
    const version = document?.version;
    const choices: (vscode.QuickPickItem & { style?: CommentStyle; action?: CommentAction })[] = [];
    for (const style of ['lcfc', 'project'] as const) {
        for (const action of ['ADD', 'MODIFY', 'REMOVE'] as const) {
            choices.push({ label: `${style === 'lcfc' ? 'LCFC' : 'Project'}: ${action}`, style, action });
        }
    }
    choices.push({ label: '$(gear) Settings', description: 'Configure your name, counter and LCFC comment content' });
    const choice = await vscode.window.showQuickPick(choices, { title: 'Comment Assistant', placeHolder: 'Wrap selected lines (or the current line)' });
    if (!choice) return;
    if (!choice.style || !choice.action) {
        await vscode.commands.executeCommand('biosBuddy.configureComments');
        return;
    }
    if (!editor || !document || !selection) {
        void vscode.window.showInformationMessage('Open a text file and select the lines to wrap first.');
        return;
    }
    if (editor.selections.length !== 1) {
        void vscode.window.showInformationMessage('Select one continuous block of lines to wrap.');
        return;
    }
    const cfg = vscode.workspace.getConfiguration('biosBuddy', document.uri);
    const name = cfg.get<string>('commentProjectName', '').trim();
    const counter = cfg.get<number>('commentProjectCounter', 1);
    if (choice.style === 'project' && !name) {
        const button = await vscode.window.showInformationMessage('Please configure your name and counter in Settings first.', 'Open Settings');
        if (button) await openCommentSettings();
        return;
    }
    const content = cfg.get<string>(`commentLcfc${choice.action[0]}${choice.action.slice(1).toLowerCase()}`, `${choice.action} LCFC Customize for NEC`);
    const pair = commentPair(choice.style, choice.action, content, name, counter, new Date());
    // Do not apply an old selection after the document changes while a prompt is open.
    if (document.isClosed || document.version !== version) {
        void vscode.window.showWarningMessage('The document changed. Select the lines again and retry.');
        return;
    }
    const start = selection.start.line;
    const end = lastSelectedLine(start, selection.end.line, selection.end.character);
    const range = new vscode.Range(start, 0, end, document.lineAt(end).text.length);
    const indent = document.lineAt(start).text.match(/^[\t ]*/)![0];
    const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    await editor.edit(edit => edit.replace(range, wrapComment(document.getText(range), pair, indent, eol)));
}
