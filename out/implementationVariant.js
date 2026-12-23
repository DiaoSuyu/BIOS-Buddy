"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.variantInstalls = variantInstalls;
exports.variantTemplates = variantTemplates;
const implementationCore_1 = require("./implementationCore");
const id = /^[A-Za-z_]\w*$/;
const identifier = '[A-Za-z_]\\w*';
const compact = (value) => value.replace(/\s/g, '');
const escape = (value) => value.replace(/[.*+?^(){}|[\]\\]/g, '\\$&');
const pat = (value) => value.split(/(->|\.)/).map(escape).join('\\s*');
const boundary = (body, at) => /(?:^|[;{}])\s*$/.test(body.slice(0, at));
function topLevel(body, at) {
    if (!boundary(body, at))
        return false;
    let depth = 0;
    for (const brace of body.slice(0, at).match(/[{}]/g) ?? [])
        depth += brace === '{' ? 1 : -1;
    return depth === 0;
}
function branches(body) {
    const result = [];
    const re = /\bif\s*\(\s*([A-Za-z_]\w*(?:\s*(?:->|\.)\s*[A-Za-z_]\w*)?)\s*(==|!=)\s*(\w+)\s*\)\s*\{/g;
    for (const m of body.matchAll(re)) {
        if (!topLevel(body, m.index))
            continue;
        const start = m.index + m[0].length - 1, middle = (0, implementationCore_1.closeOf)(body, start);
        if (middle < 0)
            continue;
        const tail = /^\s*else\s*\{/.exec(body.slice(middle + 1));
        if (!tail)
            continue;
        const next = middle + tail[0].length, end = (0, implementationCore_1.closeOf)(body, next);
        if (end < 0)
            continue;
        result.push({ at: m.index, end: end + 1, guard: { path: compact(m[1]), value: m[3], equal: m[2] === '==' },
            yes: body.slice(start + 1, middle), no: body.slice(next + 1, end) });
    }
    return result;
}
function modified(body, path) {
    const target = '\\b' + pat(path) + '\\b';
    const op = '(?:=(?!=)|(?:[+\\-*/%&|^]|<<|>>)=|\\+\\+|--)';
    return new RegExp(target + '\\s*' + op + '|(?:\\+\\+|--)\\s*' + target + '|&\\s*\\(*\\s*' + target + '(?!\\s*(?:->|\\.))').test(body);
}
function formal(s, fn, slot) {
    const name = fn.params[slot];
    const end = (0, implementationCore_1.closeOf)(s, fn.paramsStart - 1);
    const part = (0, implementationCore_1.split)(s, fn.paramsStart, end, ',')[slot];
    if (!part || !id.test(name))
        return;
    return new RegExp('^\\s*(?:(?:IN|OUT|CONST|const)\\s+)*(' + identifier + ')\\s*\\*\\s*' + name + '\\s*$')
        .exec(s.slice(...part))?.[1];
}
const macro = (original, name) => new RegExp('^[ \\t]*#\\s*define\\s+' + name + '\\b', 'm').test(original);
const directives = (original) => /^[ \t]*#/m.test(original);
function copiesInstallBranch(block, guidVar, sizeVar) {
    // Exactly the two independent assignments, in either order, no hidden path.
    const statements = block.split(';').map(x => x.trim()).filter(Boolean);
    if (statements.length !== 2 || !/;\s*$/.test(block))
        return;
    const guid = statements.map(x => new RegExp('^' + guidVar + '\\s*=\\s*&\\s*(' + identifier + ')$').exec(x)?.[1]).find(Boolean);
    const type = statements.map(x => new RegExp('^' + sizeVar + '\\s*=\\s*sizeof\\s*\\(\\s*(' + identifier + ')\\s*\\)$').exec(x)?.[1]).find(Boolean);
    return guid && type ? { guid, type } : undefined;
}
// When an installer accepts a record containing a table pointer and selector,
// the selected GUID and copied size must agree on the same branch. Do not
// promote either version just because its name appears in the same module.
function variantInstalls(text, guids, types, member) {
    if (!id.test(member) || !text.includes('CopyMem') || !text.includes('InstallMultipleProtocolInterfaces'))
        return [];
    const s = (0, implementationCore_1.cleaned)(text), original = (0, implementationCore_1.code)(text), hits = [];
    for (const fn of (0, implementationCore_1.functionScopes)(s)) {
        if (macro(original, fn.name))
            continue;
        const body = s.slice(fn.start, fn.end);
        if (!body.includes('CopyMem') || !body.includes('InstallMultipleProtocolInterfaces'))
            continue;
        const arms = branches(body);
        if (!arms.length)
            continue;
        const installs = /\bgBS\s*->\s*(InstallMultipleProtocolInterfaces)\s*\(/g;
        for (const call of body.matchAll(installs)) {
            const at = call.index, open = at + call[0].length - 1, end = (0, implementationCore_1.closeOf)(body, open);
            if (end < 0 || directives(original.slice(fn.start, fn.start + at)))
                continue;
            const args = (0, implementationCore_1.split)(body, open + 1, end, ',').map(([a, b]) => compact(body.slice(a, b)));
            for (let i = 1; i + 1 < args.length && args[i] !== 'NULL'; i += 2) {
                const guidVar = args[i], dest = args[i + 1];
                if (!id.test(guidVar) || !/^&[A-Za-z_]\w*->[A-Za-z_]\w*$/.test(dest))
                    continue;
                const offset = fn.start + at + call[0].indexOf(call[1]);
                const pre = body.slice(0, at), object = dest.slice(1).split('->')[0], field = dest.slice(1);
                if (/(?:^|[;{}])\s*[A-Za-z_]\w*\s*:(?!:)/.test(pre))
                    continue;
                const copies = [...pre.matchAll(new RegExp('\\bCopyMem\\s*\\(\\s*&\\s*' + pat(field) +
                        '\\s*,\\s*(' + identifier + ')\\s*->\\s*(' + identifier + ')\\s*,\\s*(' + identifier + ')\\s*\\)\\s*;', 'g'))];
                if (copies.length !== 1)
                    continue;
                const copy = copies[0], src = copy[1], slot = fn.params.indexOf(src);
                const owner = formal(s, fn, slot);
                if (!owner || !topLevel(pre, copy.index))
                    continue;
                const afterCopy = pre.slice(copy.index + copy[0].length);
                if ([object, field, field + '.' + member].some(x => modified(afterCopy, x)) ||
                    new RegExp('(?:[(,])\\s*' + object + '\\s*[,)]').test(afterCopy))
                    continue;
                for (const arm of arms) {
                    if (arm.end > copy.index || !arm.guard.path.startsWith(src + '->'))
                        continue;
                    if (modified(pre.slice(arm.end), guidVar) || modified(pre.slice(arm.end), copy[3]) ||
                        [src, arm.guard.path, src + '->' + copy[2]].some(x => modified(pre, x)) ||
                        new RegExp('(?:[(,])\\s*' + src + '\\s*[,)]').test(pre))
                        continue;
                    if (arms.some(other => other !== arm && other.at < at && new RegExp('\\b' + guidVar + '\\s*=(?!=)').test(other.yes + other.no)))
                        continue;
                    if (new RegExp('\\b' + guidVar + '\\s*=(?!=)|\\b' + copy[3] + '\\s*=(?!=)').test(pre.slice(0, arm.at)))
                        continue;
                    const a = copiesInstallBranch(arm.yes, guidVar, copy[3]), b = copiesInstallBranch(arm.no, guidVar, copy[3]);
                    if (!a || !b || a.guid === b.guid || a.type === b.type)
                        continue;
                    const selector = arm.guard.path.slice(src.length + 2);
                    for (const [branch, equal] of [[a, arm.guard.equal], [b, !arm.guard.equal]]) {
                        if (guids.has(branch.guid) && types.has(branch.type))
                            hits.push({
                                guid: branch.guid, offset, interfaceText: dest, name: fn.name, slot, arity: fn.params.length, owner, internal: fn.internal,
                                selector, field: copy[2], value: arm.guard.value, equal,
                            });
                    }
                }
            }
        }
    }
    return hits;
}
function seed(body, object, route) {
    const field = object + '.' + route.field, select = object + '.' + route.selector;
    const write = (path) => new RegExp('\\b' + pat(path) + '\\s*=(?!=)', 'g');
    const copies = [...body.matchAll(new RegExp('\\b' + pat(select) + '\\s*=\\s*(' + identifier +
            '(?:\\s*(?:->|\\.)\\s*' + identifier + ')?)\\s*;', 'g'))];
    if (copies.length !== 1 || [...body.matchAll(write(select))].length !== 1 ||
        !topLevel(body, copies[0].index))
        return [];
    const direct = compact(copies[0][1]), after = copies[0].index + copies[0][0].length;
    const hits = [];
    for (const branch of branches(body)) {
        if (branch.at < after || branch.guard.path !== direct || branch.guard.value !== route.value ||
            [object, direct, direct.split(/->|\./)[0]].some(p => modified(body.slice(after, branch.end), p)))
            continue;
        const slot = (part) => new RegExp('^\\s*' + pat(field) + '\\s*=\\s*&\\s*(' + identifier + ')\\s*;\\s*$').exec(part)?.[1];
        const yes = slot(branch.yes), no = slot(branch.no);
        if (!yes || !no || yes === no ||
            [...body.matchAll(write(field))].length !== 2 ||
            [object, field, select].some(p => modified(body.slice(branch.end), p)) ||
            new RegExp('(?:[(,])\\s*&\\s*' + object + '\\s*[,)]').test(body.slice(0, branch.at)))
            continue;
        hits.push(route.equal === branch.guard.equal ? yes : no);
    }
    return hits;
}
// Only actual/formal transfer via a simple direct call, with at most one
// forwarding function. Never substitute a same-named field from another INF.
function variantTemplates(sources, installKey, route) {
    const hits = [];
    const views = sources.map(({ key, text }) => ({ key, s: (0, implementationCore_1.cleaned)(text), original: (0, implementationCore_1.code)(text) }));
    const parsed = new Map();
    const scopes = (view) => {
        let result = parsed.get(view.key);
        if (!result) {
            result = (0, implementationCore_1.functionScopes)(view.s);
            parsed.set(view.key, result);
        }
        return result;
    };
    function visit(target, key, forward) {
        const definitions = views.filter(v => (!target.internal || v.key === key) && v.s.includes(target.name))
            .flatMap(v => scopes(v).filter(f => f.name === target.name && (!f.internal || v.key === key)));
        if (definitions.length !== 1)
            return;
        for (const view of views) {
            if ((target.internal && view.key !== key) || !view.s.includes(target.name) || macro(view.original, target.name))
                continue;
            for (const fn of scopes(view)) {
                if (fn.name === target.name || fn.name === route.name)
                    continue;
                const body = view.s.slice(fn.start, fn.end);
                const calls = new RegExp('\\b' + target.name + '\\s*\\(', 'g');
                for (const call of body.matchAll(calls)) {
                    const at = call.index, open = at + call[0].length - 1, end = (0, implementationCore_1.closeOf)(body, open);
                    const assign = /(?:^|[;{}])(\s*(?:[A-Za-z_]\w*\s*=\s*)?)$/.exec(body.slice(0, at));
                    if (end < 0 || !assign || !topLevel(body, at - assign[1].length) ||
                        !/^\s*;/.test(body.slice(end + 1)) || directives(view.original.slice(fn.start, fn.start + at)) ||
                        /\bgoto\b/.test(body.slice(0, at)))
                        continue;
                    const args = (0, implementationCore_1.split)(body, open + 1, end, ',').map(([a, b]) => compact(body.slice(a, b)));
                    if (args.length !== target.arity)
                        continue;
                    const actual = args[target.slot], slot = fn.params.indexOf(actual);
                    if (slot >= 0 && !forward && formal(view.s, fn, slot) === route.owner &&
                        !modified(body.slice(0, at), actual) &&
                        !modified(body.slice(0, at), actual + '->' + route.field) &&
                        !modified(body.slice(0, at), actual + '->' + route.selector) &&
                        !new RegExp('(?:[(,])\\s*' + actual + '\\s*[,)]').test(body.slice(0, at))) {
                        visit({ name: fn.name, slot, arity: fn.params.length, internal: fn.internal }, view.key, { name: fn.name, key: view.key });
                    }
                    else if (/^&[A-Za-z_]\w*$/.test(actual)) {
                        const object = actual.slice(1);
                        const decl = new RegExp('\\b' + route.owner + '\\s+' + object + '\\b\\s*(?=[;=])', 'g');
                        if ([...view.s.slice(0, fn.start + at).matchAll(decl)].filter(m => !scopes(view).some(f => f !== fn && f.start <= m.index && m.index < f.end)).length !== 1)
                            continue;
                        for (const instance of seed(body.slice(0, at), object, route))
                            hits.push({ key: view.key, instance, via: forward });
                    }
                }
            }
        }
    }
    visit(route, installKey);
    return hits;
}
//# sourceMappingURL=implementationVariant.js.map