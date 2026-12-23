"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.privateProtocolRoutes = privateProtocolRoutes;
exports.privateProtocolRouteBindings = privateProtocolRouteBindings;
exports.privateProtocolListAnchor = privateProtocolListAnchor;
exports.privateProtocolListBindings = privateProtocolListBindings;
const implementationCore_1 = require("./implementationCore");
const implementationNestedSlot_1 = require("./implementationNestedSlot");
const id = /^[A-Za-z_]\w*$/;
const word = '[A-Za-z_]\\w*';
const trimCompact = (s) => s.replace(/\s+/g, '');
const reEscape = (s) => s.replace(/[.*+?^$\u007b\u007d()|[\]\\]/g, '\\$&');
function field(text) {
    let expr = text.trim();
    if (!expr.startsWith('&'))
        return;
    expr = expr.slice(1).trim();
    if (expr.startsWith('(') && (0, implementationCore_1.closeOf)(expr, 0) === expr.length - 1)
        expr = expr.slice(1, -1).trim();
    const m = /^([A-Za-z_]\w*)\s*->\s*([A-Za-z_]\w*)$/.exec(expr);
    return m && { base: m[1], field: m[2] } || undefined;
}
function callArgs(s, open) {
    const end = (0, implementationCore_1.closeOf)(s, open);
    if (end < 0)
        return;
    return { end, args: (0, implementationCore_1.split)(s, open + 1, end, ',').map(([a, b]) => s.slice(a, b).trim()) };
}
function* callStatements(s, re) {
    for (const m of s.matchAll(re)) {
        const start = m.index, open = start + m[0].length - 1, parsed = callArgs(s, open);
        if (parsed && /^\s*;/.test(s.slice(parsed.end + 1)))
            yield { m, start, ...parsed };
    }
}
function pointerTypes(s, name) {
    if (!id.test(name))
        return new Set();
    return new Set([...s.matchAll(new RegExp('\\b(' + word + ')\\s*\\*\\s*' + name + '\\b\\s*(?=[=;,)])', 'g'))]
        .map(m => m[1]).filter(x => !['VOID', 'void', 'return', 'case', 'else', 'sizeof', '_Alignof'].includes(x)));
}
function typed(s, name, type) {
    const t = pointerTypes(s, name);
    return t.size === 1 && t.has(type);
}
function stack(s, at) {
    const out = [];
    for (const m of s.slice(0, at).matchAll(/[{}]/g)) {
        if (m[0] === '{')
            out.push(m.index);
        else
            out.pop();
    }
    return out;
}
function prefix(a, b) {
    return a.length <= b.length && a.every((part, index) => part === b[index]);
}
function startsStatement(s, at) {
    return /(?:^|[;{}])\s*$/.test(s.slice(0, at));
}
function ranges(s, scope, at) { return s.slice(scope.paramsStart, at); }
function overwritten(t, base, selected, member) {
    const subject = '\\b' + base + '\\s*(?:->\\s*' + selected + '\\b' +
        (member ? '(?:\\s*\\.\\s*' + member + '\\b)?' : '') + ')?\\s*';
    return new RegExp(subject + '=(?!=)|&\\s*\\(?\\s*' + base + '\\b\\s*(?=[,)])').test(t);
}
function stageWrites(s, f) {
    const rhs = new RegExp('\\b' + f.base + '\\s*->\\s*' + f.field + '\\s*\\.\\s*(' + word +
        '(?:\\s*\\.\\s*' + word + ')*)\\s*(?=[+\\-*/%&|^]?=(?!=)|\\+\\+|--)', 'g');
    return [...s.matchAll(rhs)].map(m => trimCompact(m[1]));
}
function listRoute(body, install, f, owner, preamble) {
    // Match the standard EDK list iteration shape exactly. All three uses of
    // the list head and all uses of the recovered node must agree.
    const forLoop = /\bfor\s*\(/g;
    const matching = [];
    for (const m of body.matchAll(forLoop)) {
        const open = m.index + m[0].length - 1, close = (0, implementationCore_1.closeOf)(body, open);
        if (close < 0 || close >= install)
            continue;
        const head = /^\s*([A-Za-z_]\w*)\s*=\s*GetFirstNode\s*\(\s*([^();,]+)\s*\)\s*;\s*!\s*IsNull\s*\(\s*([^();,]+)\s*,\s*([A-Za-z_]\w*)\s*\)\s*;\s*([A-Za-z_]\w*)\s*=\s*GetNextNode\s*\(\s*([^();,]+)\s*,\s*([A-Za-z_]\w*)\s*\)\s*$/.exec(body.slice(open + 1, close));
        if (!head || head[1] !== head[4] || head[1] !== head[5] || head[1] !== head[7] ||
            trimCompact(head[2]) !== trimCompact(head[3]) || trimCompact(head[2]) !== trimCompact(head[6]))
            continue;
        const brace = /^\s*\{/.exec(body.slice(close + 1));
        if (!brace)
            continue;
        const at = close + brace[0].length;
        if (!stack(body, install).includes(at))
            continue;
        const before = body.slice(at + 1, install);
        const recover = new RegExp('\\b' + f.base + '\\s*=\\s*(' + word + ')\\s*\\(\\s*' + head[1] + '\\s*\\)\\s*;', 'g');
        const copies = [...before.matchAll(recover)];
        if (copies.length !== 1 || !startsStatement(before, copies[0].index) ||
            stack(before, copies[0].index).length ||
            overwritten(before.slice(copies[0].index + copies[0][0].length), f.base, f.field))
            continue;
        const headText = trimCompact(head[2]);
        if (!/^&[A-Za-z_]\w*(?:->\w+|\.\w+)*$/.test(headText))
            continue;
        matching.push({ at: m.index, macro: copies[0][1], head: headText,
            overwrittenMembers: stageWrites(before.slice(copies[0].index + copies[0][0].length), f) });
    }
    if (matching.length !== 1)
        return [];
    const { at, macro, head, overwrittenMembers } = matching[0], before = body.slice(0, at);
    const initializes = [...callStatements(before, /\bInitializeListHead\s*\(/g)].filter(c => c.args.length === 1 && trimCompact(c.args[0]) === head && startsStatement(before, c.start) && stack(before, c.start).length === 0);
    if (initializes.length !== 1)
        return [];
    const routes = [];
    for (const insert of callStatements(before, /\bInsert(?:Tail|Head)List\s*\(/g)) {
        if (insert.args.length !== 2 || trimCompact(insert.args[0]) !== head || !startsStatement(before, insert.start) ||
            insert.start < initializes[0].end)
            continue;
        const node = field(insert.args[1]);
        if (!node || !typed(preamble + before.slice(0, insert.start), node.base, owner))
            return [];
        const make = new RegExp('\\b' + node.base + '\\s*=\\s*(' + word + ')\\s*\\(', 'g');
        const choices = [...callStatements(before.slice(0, insert.start), make)].filter(c => initializes[0].end < c.start && startsStatement(before, c.start) &&
            prefix(stack(before, c.start), stack(before, insert.start)) &&
            !overwritten(before.slice(c.end + 1, insert.start), node.base, f.field));
        if (choices.length !== 1 || choices[0].m[1] === macro)
            return [];
        routes.push({ owner, field: f.field, name: choices[0].m[1], kind: 'constructor', list: { macro, link: node.field },
            overwrittenMembers: [...overwrittenMembers, ...stageWrites(before.slice(choices[0].end + 1, insert.start), { base: node.base, field: f.field })] });
    }
    // Any other address-taking of the list can insert/dequeue a distinct owner.
    // The exact initialization, inserts and observed iteration are the graph.
    const allowed = /\b(?:InitializeListHead|InsertTailList|InsertHeadList)\s*\(/g;
    let remaining = before;
    for (const c of [...callStatements(before, allowed)].reverse()) {
        if (trimCompact(c.args[0] ?? '') === head)
            remaining = remaining.slice(0, c.start) + ' ' + remaining.slice(c.end + 1);
    }
    const live = trimCompact(remaining);
    if (live.includes(head) || new RegExp('\\b' + reEscape(head.slice(1)) + '\\b(?:[.>]\\w+)*(?:=(?!=)|\\+\\+|--)').test(live))
        return [];
    const unique = new Map(routes.map(r => [r.name + ':' + r.list.link, r]));
    return unique.size === 1 ? [...unique.values()] : [];
}
// Follow only the object passed in the registered interface expression, with
// corroborating by-value field evidence from the installing module.
function privateProtocolRoutes(text, interfaceText, offset, declarations) {
    const target = field(interfaceText);
    if (!target || !declarations.length || !text.includes('InstallProtocol') &&
        !text.includes('InstallMultipleProtocol'))
        return [];
    const s = (0, implementationCore_1.cleaned)(text), scope = (0, implementationCore_1.functionScopes)(s).find(f => f.start <= offset && offset < f.end);
    if (!scope)
        return [];
    const owners = new Set(declarations.filter(d => d.field === target.field &&
        typed(ranges(s, scope, offset), target.base, d.owner)).map(d => d.owner));
    if (owners.size !== 1)
        return [];
    const owner = [...owners][0], before = s.slice(scope.start, offset);
    if ((0, implementationCore_1.code)(text).slice(scope.start, offset).includes('#'))
        return [];
    const graph = listRoute(before, before.length, target, owner, s.slice(scope.paramsStart, scope.start));
    if (graph.length)
        return graph;
    const result = [];
    const phases = stack(before, before.length);
    const init = new RegExp('\\b(?:(' + target.base + ')\\s*=\\s*)?(' + word + ')\\s*\\(', 'g');
    for (const call of callStatements(before, init)) {
        if (result.length >= 8)
            return [];
        const [, assign, name] = call.m;
        if (/^(?:if|while|for|switch|return|sizeof|FreePool|CopyMem|ZeroMem|ASSERT.*)$/.test(name) ||
            !startsStatement(before, call.start) || !prefix(stack(before, call.start), phases) ||
            overwritten(before.slice(call.end + 1), target.base, target.field))
            continue;
        if (!assign && (call.args.length !== 1 || call.args[0] !== target.base))
            continue;
        result.push({ owner, field: target.field, name, kind: assign ? 'constructor' : 'initializer',
            overwrittenMembers: stageWrites(before.slice(call.end + 1), target) });
    }
    return result;
}
function declaredResult(source, scope, type) {
    const prefix = source.slice(0, scope.offset);
    const start = Math.max(prefix.lastIndexOf(';'), prefix.lastIndexOf('}')) + 1;
    return new RegExp('\\b' + type + '\\s*\\*\\s*(?:EFIAPI\\s*)?$').test(prefix.slice(start));
}
function assignments(source, body, baseOffset, base, fieldName, member, end) {
    const atEnd = stack(body, end), src = body.slice(0, end);
    const re = new RegExp('\\b' + base + '\\s*->\\s*' + fieldName + '\\s*\\.\\s*' + member + '\\s*=\\s*&?\\s*(' + word + ')\\s*;', 'g');
    const hits = [];
    for (const m of src.matchAll(re)) {
        if (m[1] === 'NULL' || !startsStatement(src, m.index) || !prefix(stack(src, m.index), atEnd) ||
            overwritten(src.slice(m.index + m[0].length), base, fieldName, member) ||
            (0, implementationCore_1.code)(source).slice(baseOffset + m.index, baseOffset + end).includes('#'))
            continue;
        hits.push({ name: m[1], offset: baseOffset + m.index + m[0].lastIndexOf(m[1]) });
    }
    return hits;
}
// A caller passes only header content owned by the same INF. The CR proof
// does not trust a same-named macro in a different library.
function privateProtocolRouteBindings(route, text, type, member, index, macroHeaders = [], external = true, nested) {
    const path = nested?.fields.join('.') ?? member;
    const overwrote = (writes) => writes?.some(write => path === write || path.startsWith(write + '.'));
    if (![route.name, route.owner, route.field, type, member].every(v => id.test(v)) ||
        overwrote(route.overwrittenMembers) || !text.includes(route.name) || !text.includes(route.owner))
        return [];
    if (route.list) {
        const { macro, link } = route.list;
        const fields = new Set([text, ...macroHeaders].flatMap(h => {
            const f = (0, implementationCore_1.handleRecoveryField)(h, { anchorGuid: '', targetGuid: '', handle: '', ownerType: route.owner, recoveryMacro: macro });
            return f ? [f] : [];
        }));
        if (fields.size !== 1 || !fields.has(link))
            return [];
    }
    const s = (0, implementationCore_1.cleaned)(text);
    const defs = (0, implementationCore_1.functionScopes)(s).filter(f => f.name === route.name && (!external || !f.internal));
    if (defs.length !== 1)
        return [];
    const scope = defs[0], body = s.slice(scope.start, scope.end);
    if (route.kind === 'constructor') {
        if (nested || !declaredResult(s, scope, route.owner))
            return [];
        const returns = [...body.matchAll(/\breturn\s+([A-Za-z_]\w*)\s*;/g)].filter(m => m[1] !== 'NULL');
        if (returns.length !== 1 || !typed(ranges(s, scope, scope.start + returns[0].index), returns[0][1], route.owner))
            return [];
        const matches = assignments(text, body, scope.start, returns[0][1], route.field, member, returns[0].index);
        return matches.length === 1 ? [{ ...matches[0], route: route.name + (route.list ? ' -> list -> ' + route.list.macro : '') }] : [];
    }
    if (scope.params.length !== 1 || !typed(ranges(s, scope, scope.start), scope.params[0], route.owner))
        return [];
    const base = scope.params[0];
    const out = nested ? [] : assignments(text, body, scope.start, base, route.field, member, body.length);
    for (const copy of callStatements(body, /\bCopyMem\s*\(/g)) {
        if (copy.args.length !== 3 || !startsStatement(body, copy.start) || stack(body, copy.start).length)
            continue;
        const dest = field(copy.args[0]), template = /^&\s*([A-Za-z_]\w*)$/.exec(copy.args[1])?.[1];
        if (!dest || dest.base !== base || dest.field !== route.field || !template)
            continue;
        const allowed = ['sizeof(' + type + ')', 'sizeof(' + template + ')', 'sizeof' + template];
        const tail = body.slice(copy.end + 1);
        if (!allowed.includes(trimCompact(copy.args[2])) ||
            overwritten(tail, base, route.field, member) ||
            overwrote(stageWrites(tail, { base, field: route.field })) ||
            (nested && graphClobber(tail, base, route.field, path)) ||
            (0, implementationCore_1.code)(text).slice(scope.start + copy.start, scope.end).includes('#'))
            continue;
        const bindings = nested ? (0, implementationNestedSlot_1.nestedProtocolBindings)(text, type, nested) : (0, implementationCore_1.findBindings)(text, type, member, index);
        out.push(...bindings.filter(b => b.instance === template));
    }
    return out.length === 1 ? [{ ...out[0], route: route.name }] : [];
}
// A different named member of the same interface (e.g. Io.Write vs Mem.Write)
// is neither a matching implementation nor a clobber of this selected slot.
function graphClobber(s, base, fieldName, memberPath) {
    if (overwritten(s, base, fieldName) || stageWrites(s, { base, field: fieldName })
        .some(w => memberPath === w || memberPath.startsWith(w + '.')))
        return true;
    const entry = '\\b' + base + '\\s*->\\s*' + fieldName + '\\b';
    const parts = memberPath.split('.');
    // A pointer to the record/slot can mutate the binding. Recognize a simple
    // local alias (read/calls are fine), then reject explicit alias writes.
    const alias = new RegExp('\\b(' + word + ')\\s*=\\s*&\\s*\\(?\\s*' + entry + '\\s*\\)?\\s*;', 'g');
    const aliases = [...s.matchAll(alias)];
    const withoutAlias = s.replace(alias, '');
    const writes = '(?:=(?!=)|(?:[+\\-*/%&|^]|<<|>>)=|\\+\\+|--)';
    const prefixAddress = (prefix) => new RegExp('&\\s*\\(?\\s*' + prefix +
        '(?!\\s*\\.)').test(withoutAlias) ||
        new RegExp(prefix + '(?!\\s*\\.)\\s*' + writes).test(withoutAlias);
    if (prefixAddress(entry) || parts.some((_, i) => prefixAddress(entry +
        parts.slice(0, i + 1).map(k => '\\s*\\.\\s*' + k + '\\b').join(''))))
        return true;
    return aliases.some(a => {
        const ptr = '\\b' + a[1] + '\\b\\s*->\\s*';
        return new RegExp('\\*\\s*' + a[1] + '\\b\\s*' + writes + '|&\\s*' + a[1] + '\\b').test(withoutAlias) ||
            parts.some((_, i) => new RegExp(ptr + parts.slice(0, i + 1).join('\\s*\\.\\s*') +
                '(?!\\w|\\s*\\.)\\s*' + writes).test(withoutAlias) ||
                new RegExp('&\\s*' + ptr + parts.slice(0, i + 1).join('\\s*\\.\\s*') + '(?!\\w|\\s*\\.)').test(withoutAlias));
    });
}
function privateProtocolListAnchor(text, interfaceText, offset, declarations, nested) {
    const target = field(interfaceText);
    if (!target)
        return;
    const s = (0, implementationCore_1.cleaned)(text), scope = (0, implementationCore_1.functionScopes)(s).find(f => f.start <= offset && offset < f.end);
    if (!scope || (0, implementationCore_1.code)(text).slice(scope.paramsStart, offset).includes('#'))
        return;
    const slot = scope.params.indexOf(target.base);
    if (slot < 0 || scope.params.lastIndexOf(target.base) !== slot)
        return;
    const owners = new Set(declarations.filter(d => d.field === target.field &&
        typed(ranges(s, scope, offset), target.base, d.owner)).map(d => d.owner));
    if (owners.size !== 1 || graphClobber(s.slice(scope.start, offset), target.base, target.field, nested.fields.join('.')))
        return;
    return { owner: [...owners][0], field: target.field, installer: scope.name, slot, arity: scope.params.length, internal: scope.internal };
}
function graphAllocs(body, object, owner) {
    return new RegExp('\\b' + object + '\\b\\s*=\\s*Allocate(?:Zero)?Pool\\s*\\(\\s*sizeof\\s*\\(\\s*(?:' +
        owner + '|\\*\\s*' + object + ')\\s*\\)\\s*\\)\\s*;', 'g');
}
function graphDefinitions(files) {
    return files.flatMap(file => {
        const clean = (0, implementationCore_1.cleaned)(file.text), original = (0, implementationCore_1.code)(file.text);
        return (0, implementationCore_1.functionScopes)(clean).map(scope => ({ file, clean, code: original, scope,
            body: clean.slice(scope.start, scope.end) }));
    });
}
function graphCallSites(ctx, name, end = ctx.body.length) {
    return [...callStatements(ctx.body.slice(0, end), new RegExp('\\b' + name + '\\s*\\(', 'g'))]
        .filter(c => !/(?:->|\.)\s*$/.test(ctx.body.slice(0, c.start)));
}
function graphOverwritten(ctx, base, name, path, start, end) {
    const segment = ctx.body.slice(start, end);
    return ctx.code.slice(ctx.scope.start + start, ctx.scope.start + end).includes('#') ||
        /\bgoto\b/.test(segment) || graphClobber(segment, base, name, path);
}
// Recognize an exact source path through EDK-style list recovery, a list
// insertion (or its small forwarding wrapper), returned constructor objects,
// and a typed table copy. Each link is URI-checked by the caller. We still
// report a source candidate, never a claim about the active controller.
function privateProtocolListBindings(anchor, installer, files, headers, type, member, nested) {
    if (files.length > 64 || files.reduce((n, f) => n + f.text.length, 0) > 2000000)
        return [];
    const definitions = graphDefinitions(files);
    const selected = nested.fields.join('.');
    const resolve = (name, from) => {
        const local = definitions.filter(c => c.file === from && c.scope.name === name);
        const candidates = local.length ? local : definitions.filter(c => c.scope.name === name && !c.scope.internal);
        return candidates.length === 1 ? candidates[0] : undefined;
    };
    if (resolve(anchor.installer, installer)?.file !== installer)
        return [];
    const recovered = [];
    for (const ctx of definitions) {
        if (!ctx.body.includes(anchor.installer) || resolve(anchor.installer, ctx.file)?.file !== installer)
            continue;
        for (const c of graphCallSites(ctx, anchor.installer)) {
            const object = c.args[anchor.slot];
            if (c.args.length !== anchor.arity || !object || !typed(ranges(ctx.clean, ctx.scope, ctx.scope.start + c.start), object, anchor.owner))
                continue;
            const before = ctx.body.slice(0, c.start);
            const assign = new RegExp('\\b' + object + '\\s*=\\s*(' + word + ')\\s*\\(\\s*(' + word + ')\\s*\\)\\s*;', 'g');
            const candidates = [...before.matchAll(assign)].filter(m => prefix(stack(before, m.index), stack(before, before.length)));
            if (candidates.length !== 1)
                continue;
            const [value, macro, node] = candidates[0], from = candidates[0].index;
            if (!startsStatement(before, from) || graphOverwritten(ctx, object, anchor.field, selected, from + value.length, c.start))
                continue;
            const fields = new Set([ctx.file.text, ...headers].flatMap(h => {
                const member = (0, implementationCore_1.handleRecoveryField)(h, { anchorGuid: '', targetGuid: '', handle: '', ownerType: anchor.owner, recoveryMacro: macro });
                return member ? [member] : [];
            }));
            if (fields.size !== 1)
                continue;
            const list = new RegExp('\\b' + node + '\\s*=\\s*(' + word + ')\\s*->\\s*(' + word + ')\\s*\\.\\s*(?:ForwardLink|BackLink)\\s*;', 'g');
            const heads = [...before.slice(0, from).matchAll(list)];
            if (heads.length !== 1 || !startsStatement(before, heads[0].index))
                continue;
            const [, parent, head] = heads[0];
            // Exact list owner/head is repeated by the iteration's stop
            // condition, not just a similarly named node elsewhere.
            const sentinel = new RegExp('\\b' + node + '\\s*!=\\s*&\\s*' + parent + '\\s*->\\s*' + head + '\\b');
            if (!sentinel.test(before.slice(heads[0].index + heads[0][0].length, from)) ||
                !typed(ranges(ctx.clean, ctx.scope, ctx.scope.start + from), parent, anchor.owner))
                continue;
            recovered.push({ ctx, owner: anchor.owner, head, link: [...fields][0], macro });
        }
    }
    const outputs = [];
    for (const recover of recovered.slice(0, 8)) {
        for (const add of definitions) {
            if (!add.body.includes(recover.head) || !add.body.includes(recover.link))
                continue;
            for (const insert of callStatements(add.body, /\bInsert(?:Tail|Head)List\s*\(/g)) {
                const list = field(insert.args[0] ?? ''), node = field(insert.args[1] ?? '');
                if (insert.args.length !== 2 || !list || !node || list.base === node.base ||
                    list.field !== recover.head || node.field !== recover.link || !startsStatement(add.body, insert.start))
                    continue;
                const idx = add.scope.params.indexOf(node.base), ownerIdx = add.scope.params.indexOf(list.base);
                const pre = ranges(add.clean, add.scope, add.scope.start + insert.start);
                if (!typed(pre, list.base, anchor.owner) || !typed(pre, node.base, anchor.owner))
                    continue;
                const origins = [];
                if (idx < 0)
                    origins.push({ ctx: add, object: node.base, end: insert.start });
                else if (ownerIdx >= 0 && !stack(add.body, insert.start).length &&
                    !graphOverwritten(add, node.base, anchor.field, selected, 0, insert.start) &&
                    !graphOverwritten(add, list.base, recover.head, 'ForwardLink', 0, insert.start)) {
                    for (const c of definitions) {
                        if (!c.body.includes(add.scope.name) || resolve(add.scope.name, c.file) !== add)
                            continue;
                        for (const call of graphCallSites(c, add.scope.name)) {
                            const object = call.args[idx], parent = call.args[ownerIdx];
                            const pre = ranges(c.clean, c.scope, c.scope.start + call.start);
                            if (call.args.length === add.scope.params.length && object !== parent &&
                                typed(pre, object ?? '', anchor.owner) && typed(pre, parent ?? '', anchor.owner))
                                origins.push({ ctx: c, object, end: call.start });
                        }
                    }
                }
                const prove = (ctx, object, end, via, depth) => {
                    if (depth > 4 || outputs.length >= 32)
                        return;
                    const section = ctx.body.slice(0, end);
                    const make = new RegExp('\\b' + object + '\\s*=\\s*(' + word + ')\\s*\\(', 'g');
                    for (const call of callStatements(section, make)) {
                        if (!startsStatement(section, call.start) ||
                            graphOverwritten(ctx, object, anchor.field, selected, call.end + 1, end))
                            continue;
                        const ctor = resolve(call.m[1], ctx.file);
                        if (!ctor || via.includes(ctor.file) && ctor === ctx || !declaredResult(ctor.clean, ctor.scope, anchor.owner) ||
                            ctor.scope.params.length !== call.args.length)
                            continue;
                        for (const ret of ctor.body.matchAll(/\breturn\s+([A-Za-z_]\w*)\s*;/g)) {
                            const local = ret[1], point = ret.index;
                            if (ctor.scope.params.includes(local) || !typed(ranges(ctor.clean, ctor.scope, ctor.scope.start + point), local, anchor.owner))
                                continue;
                            const seen = [...new Set([...via, ctx.file, ctor.file])];
                            const body = ctor.body.slice(0, point);
                            const allocs = [...body.matchAll(graphAllocs(body, local, anchor.owner))]
                                .filter(m => startsStatement(body, m.index) && prefix(stack(body, m.index), stack(body, point)));
                            if (allocs.length !== 1) {
                                prove(ctor, local, point, seen, depth + 1);
                                continue;
                            }
                            const allocEnd = allocs[0].index + allocs[0][0].length;
                            for (const init of callStatements(body, new RegExp('\\b(' + word + ')\\s*\\(', 'g'))) {
                                if (init.start < allocEnd || init.args.length !== 1 || init.args[0] !== local ||
                                    !startsStatement(body, init.start) || !prefix(stack(body, init.start), stack(body, point)) ||
                                    graphOverwritten(ctor, local, anchor.field, selected, allocEnd, init.start) ||
                                    graphOverwritten(ctor, local, anchor.field, selected, init.end + 1, point))
                                    continue;
                                const helper = resolve(init.m[1], ctor.file);
                                if (!helper)
                                    continue;
                                const route = { owner: anchor.owner, field: anchor.field, name: helper.scope.name, kind: 'initializer' };
                                for (const pick of privateProtocolRouteBindings(route, helper.file.text, type, member, undefined, [], helper.file !== ctor.file, nested)) {
                                    outputs.push({ ...pick, file: helper.file, via: [...seen, helper.file], route: anchor.installer + ' <- ' + recover.macro + '(' + recover.head + ') <- ' + add.scope.name +
                                            ' <- ' + ctor.scope.name + ' -> ' + pick.route });
                                }
                            }
                        }
                    }
                };
                for (const origin of origins.slice(0, 16))
                    prove(origin.ctx, origin.object, origin.end, [installer, recover.ctx.file, add.file], 0);
            }
        }
    }
    return outputs;
}
//# sourceMappingURL=implementationPrivateInit.js.map