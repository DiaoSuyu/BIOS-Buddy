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
exports.retainedImplementationResults = retainedImplementationResults;
const vscode = __importStar(require("vscode"));
const VIEW = 'biosBuddy.implementationResults';
const SHOW_SIDEBAR = 'biosBuddy.showImplementationResultsInSidebar';
const REOPEN = 'biosBuddy.reopenImplementationResults';
const OPEN = 'biosBuddy.openRetainedImplementationResult';
const emptyMessage = 'Run Find Actual Implementation or Find Config/Option Value to see results here.';
function resultChoices(hits, query) {
    const choices = [];
    for (const original of hits) {
        const { bindingSites, ...target } = original;
        const hit = Object.freeze({ ...target, binding: target.binding &&
                new vscode.Location(target.binding.uri, target.binding.range) });
        const label = hit.registration ? '$(tag) ' + hit.name + ' (registration)'
            : hit.reference ? '$(references) ' + hit.name + ' (' + hit.reference + ')'
                : hit.table ? '$(symbol-struct) ' + hit.name + ' (interface table)'
                    : '$(symbol-method) ' + (hit.member && hit.member !== hit.name ? hit.member + ' → ' : '') + hit.name;
        choices.push(Object.freeze({ label, description: vscode.workspace.asRelativePath(hit.file) + ':' + (hit.position.line + 1),
            detail: hit.reason, hit }));
        const seen = new Set();
        const addBinding = (location, name, reason, sidebarOnly) => {
            const { uri, range } = location;
            const key = uri.toString() + ':' + range.start.line + ':' + range.start.character;
            if (seen.has(key))
                return;
            seen.add(key);
            choices.push(Object.freeze({
                label: '$(link) Show binding for ' + name,
                description: vscode.workspace.asRelativePath(uri) + ':' + (range.start.line + 1),
                detail: sidebarOnly ? reason : undefined,
                hit: sidebarOnly ? Object.freeze({ ...hit, binding: new vscode.Location(uri, range) }) : hit,
                showBinding: true, sidebarOnly,
            }));
        };
        if (hit.binding)
            addBinding(hit.binding, hit.name, hit.reason, false);
        for (const site of bindingSites ?? [])
            addBinding(site.location, site.label, site.reason, true);
    }
    choices.push(Object.freeze({ label: '$(search) Open in VS Code Search', detail: 'Search references to ' + query }));
    return choices;
}
function status(choice) {
    if (!choice.hit || choice.showBinding)
        return '';
    const h = choice.hit;
    if (h.resolution === 'build-library')
        return 'Build-selected';
    if (h.resolution === 'handle-binding')
        return 'Handle match';
    if (h.resolution === 'interface-candidate' || /^(?:Workspace|Library) candidate/.test(h.reason))
        return 'Source candidate';
    return '';
}
function retainedImplementationResults(ctx, jump, search) {
    let last;
    let next = 0;
    let discardedThrough = 0;
    const changed = new vscode.EventEmitter();
    const provider = {
        onDidChangeTreeData: changed.event,
        getChildren: row => row ? [] : [...(last?.rows ?? [])],
        getParent: () => undefined,
        getTreeItem: row => {
            const choice = row.choice;
            const icon = /^\$\(([\w-]+)\) /.exec(choice.label);
            const item = new vscode.TreeItem(choice.label.slice(icon?.[0].length ?? 0));
            item.id = row.id + ':' + row.index;
            if (icon)
                item.iconPath = new vscode.ThemeIcon(icon[1]);
            item.description = choice.showBinding ? choice.description?.split(/[\\/]/).pop()
                : [status(choice), choice.description].filter(Boolean).join(' · ');
            item.tooltip = [choice.detail ?? choice.hit?.reason, choice.description].filter(Boolean).join('\n');
            item.command = { command: OPEN, title: 'Open result', arguments: [row.id, row.index] };
            return item;
        },
    };
    const view = vscode.window.createTreeView(VIEW, { treeDataProvider: provider });
    view.message = emptyMessage;
    async function showSidebar() {
        // Open the view by ID even if its container is hidden, collapsed or moved.
        // The first row may not exist in the workbench until the view is open.
        try {
            await vscode.commands.executeCommand(VIEW + '.focus');
        }
        catch (error) {
            console.warn('BIOS Buddy could not focus Search Result', error);
        }
        const row = last?.rows[0];
        if (row) {
            try {
                await view.reveal(row, { focus: true, select: true });
            }
            catch (error) {
                console.warn('BIOS Buddy could not reveal the first result', error);
            }
        }
        if (!view.visible) {
            // Visibility notifications may arrive after the focus command returns.
            await new Promise(resolve => setTimeout(resolve, 300));
            if (view.visible)
                return;
            const reopen = 'Reopen Result List';
            const action = await vscode.window.showWarningMessage('Could not open Search Result. Run View: Open View... and choose Search Result.', ...(last ? [reopen] : []));
            if (action === reopen)
                await vscode.commands.executeCommand(REOPEN);
        }
    }
    async function act(set, choice) {
        if (choice.open) {
            await choice.open();
        }
        else if (choice.sidebar) {
            await showSidebar();
        }
        else if (choice.hit) {
            const hit = choice.hit;
            if (choice.showBinding && hit.binding)
                await jump(hit.binding.uri, hit.binding.range.start);
            else
                await jump(hit.file, hit.position);
        }
        else
            await search(set.query);
    }
    async function show(set) {
        const choice = await vscode.window.showQuickPick(set.choices, {
            title: 'BIOS Buddy: ' + set.symbol, matchOnDescription: true, matchOnDetail: true, placeHolder: set.prompt,
        });
        if (choice)
            await act(set, choice);
    }
    ctx.subscriptions.push(changed, view, vscode.commands.registerCommand(SHOW_SIDEBAR, showSidebar), vscode.commands.registerCommand(OPEN, (id, index) => {
        const set = last;
        if (set?.id === id && Number.isSafeInteger(index) && set.rows[index])
            return act(set, set.rows[index].choice);
    }), vscode.commands.registerCommand(REOPEN, async () => {
        const set = last;
        if (set)
            await show(set);
        else
            await vscode.window.showInformationMessage(emptyMessage);
    }));
    function clear() {
        discardedThrough = next;
        last = undefined;
        view.description = undefined;
        view.message = emptyMessage;
        changed.fire();
    }
    if (vscode.workspace.onDidChangeWorkspaceFolders)
        ctx.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(clear));
    if (vscode.workspace.onDidChangeConfiguration)
        ctx.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('biosBuddy.projectName'))
                clear();
        }));
    function retain(set, message) {
        if (set.id <= discardedThrough || (last && set.id <= last.id))
            return false;
        last = set;
        view.description = set.symbol + ' · ' + set.count;
        view.message = message;
        changed.fire();
        return true;
    }
    return {
        begin: () => ++next,
        async showValues(id, symbol, items, message, focus = true, fallback) {
            const choices = (!items.length && fallback ? [fallback] : items).map(item => Object.freeze(item));
            const rows = choices.map((choice, index) => Object.freeze({ id, index, choice }));
            const set = { id, symbol, query: symbol, prompt: 'Choose a definition to open', count: items.length, rows, choices };
            if (!retain(set, message))
                return false;
            if (focus)
                await showSidebar();
            return last === set;
        },
        publish(id, symbol, query, hits, prompt) {
            const all = resultChoices(hits, query);
            const rows = Object.freeze(all.map((choice, index) => Object.freeze({ id, index, choice })));
            const choices = all.filter(choice => !choice.sidebarOnly);
            // Leave native Search as the last picker row. It is also available
            // in the retained tree without losing other choices.
            choices.splice(choices.length - 1, 0, Object.freeze({ label: '$(list-tree) Show Results in Sidebar',
                description: 'BIOS Buddy → Search Result', sidebar: true }));
            const set = Object.freeze({ id, symbol, query, prompt, count: hits.length, rows, choices: Object.freeze(choices) });
            retain(set, hits.length ? undefined : 'No verified implementation. You can open VS Code Search below.');
            return set;
        },
        show,
    };
}
//# sourceMappingURL=implementationResults.js.map