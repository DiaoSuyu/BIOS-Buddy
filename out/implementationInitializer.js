"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.initializerCalls = initializerCalls;
exports.initializerTemplates = initializerTemplates;
const implementationCore_1 = require("./implementationCore");
const ident = '[A-Za-z_]\\w*';
const id = /^[A-Za-z_]\w*$/;
const compact = (s) => s.replace(/\s/g, '');
const access = '(?:\\s*->\\s*|\\s*\\.\\s*)';
const cpp = (s) => /^[ \t]*#/m.test(s);
function reaches(prefix, at) {
    if (!/(?:^|[;{}])\s*$/.test(prefix.slice(0, at)))
        return false;
    let braces = 0;
    for (const token of prefix.slice(at).match(/[{}]/g) ?? []) {
        if (token === '{')
            braces++;
        else if (--braces < 0)
            return false;
    }
    return true;
}
const label = /(?:^|[;{}])\s*[A-Za-z_]\w*\s*:(?!:)/;
const definedMacro = (original, name) => new RegExp('^[ \\t]*#\\s*define\\s+' + name + '\\b', 'm').test(original);
function touches(s, object, field, member) {
    const base = '\\b' + object + '\\b', path = base + access + field + '\\b';
    const write = '(?:=(?!=)|(?:[+\\-*/%&|^]|<<|>>)=|\\+\\+|--)';
    const re = new RegExp('(?:' + base + '|' + path + '(?:' + access + member + '\\b)?)\\s*' + write +
        '|&\\s*\\(*\\s*(?:' + path + '|' + base + '(?!\\s*(?:(?:->|\\.)|\\w)))', 'g');
    return [...s.matchAll(re)].some(m => !/(?:->|\.)\s*$/.test(s.slice(0, m.index)));
}
// The installer must pass the exact typed local holding the registered field,
// not a nested expression, a different pointer, a macro or a conditional call.
function initializerCalls(text, interfaceText, offset, member) {
    const path = /^&(?:\(([^()]+)\)|([^()]+))$/.exec(compact(interfaceText));
    const match = path && /^([A-Za-z_]\w*)->([A-Za-z_]\w*)$/.exec(path[1] ?? path[2]);
    if (!match || !id.test(member))
        return [];
    const [, object, field] = match;
    const s = (0, implementationCore_1.cleaned)(text), original = (0, implementationCore_1.code)(text);
    const scope = (0, implementationCore_1.functionScopes)(s).find(f => f.start <= offset && offset < f.end);
    if (!scope)
        return [];
    const body = s.slice(scope.start, offset);
    const decls = [...s.slice(scope.paramsStart, offset).matchAll(new RegExp('\\b(' + ident + ')\\s*\\*\\s*' + object + '\\s*(?=[;,)])', 'g'))];
    if (decls.length !== 1 || cpp(original.slice(scope.start, offset)) || label.test(body))
        return [];
    const owner = decls[0][1], results = [];
    const calls = /(?:^|(?<=[;{}]))\s*(?:([A-Za-z_]\w*)\s*=\s*)?([A-Za-z_]\w*)\s*\(([^();{}]*)\)\s*;/g;
    for (const m of body.matchAll(calls)) {
        const at = m.index, after = body.slice(at + m[0].length);
        if (!reaches(body, at) || touches(after, object, field, member) ||
            new RegExp('[(,]\\s*' + object + '\\s*[,)]').test(after) ||
            definedMacro(original, m[2]))
            continue;
        const args = m[3].split(',').map(compact);
        const matching = args.flatMap((a, i) => a === object || a === '&' + object ? [i] : []);
        if (matching.length !== 1)
            continue;
        const slot = matching[0], output = args[slot][0] === '&';
        if (output && (!m[1] || !new RegExp('^\\s*if\\s*\\(\\s*EFI_ERROR\\s*\\(\\s*' + m[1] +
            '\\s*\\)\\s*\\)\\s*\\{\\s*return\\s+' + m[1] + '\\s*;\\s*\\}').test(after)))
            continue;
        if (!output && m[1])
            continue;
        results.push({ name: m[2], owner, field, member, slot, arity: args.length, output });
    }
    return results;
}
function formal(s, fn, call) {
    const end = (0, implementationCore_1.closeOf)(s, fn.paramsStart - 1);
    const piece = (0, implementationCore_1.split)(s, fn.paramsStart, end, ',')[call.slot];
    const param = fn.params[call.slot];
    if (!piece || !id.test(param))
        return;
    const decl = '^\\s*(?:(?:IN|OUT|CONST|const)\\s+)*' + call.owner + '\\s*' +
        (call.output ? '\\*\\s*\\*' : '\\*') + '\\s*' + param + '\\s*$';
    return new RegExp(decl).test(s.slice(...piece)) ? param : undefined;
}
function branchGuard(body, point, other) {
    const choices = /\bif\s*\(\s*([A-Za-z_]\w*)\s*->\s*([A-Za-z_]\w*)\s*(==|!=)\s*([A-Za-z_0-9]+)\s*\)\s*\{/g;
    for (const m of body.matchAll(choices)) {
        const a = m.index + m[0].length - 1, b = (0, implementationCore_1.closeOf)(body, a);
        if (b < 0 || !reaches(body, m.index))
            continue;
        const tail = /^\s*else\s*\{/.exec(body.slice(b + 1));
        if (!tail)
            continue;
        const c = b + tail[0].length, d = (0, implementationCore_1.closeOf)(body, c);
        if (d < 0 || /\b(?:return|goto|break|continue)\b/.test(body.slice(a + 1, d)))
            continue;
        const inThen = (p) => p > a && p < b && reaches(body.slice(a + 1, b), p - a - 1);
        const inElse = (p) => p > c && p < d && reaches(body.slice(c + 1, d), p - c - 1);
        if (inThen(point) && inElse(other))
            return m[1] + '->' + m[2] + ' ' + m[3] + ' ' + m[4];
        if (inElse(point) && inThen(other))
            return m[1] + '->' + m[2] + ' ' + (m[3] === '==' ? '!=' : '==') + ' ' + m[4];
    }
}
function proof(s, fn, call, parameter, types) {
    let body = s.slice(fn.start, fn.end), object = parameter;
    if (label.test(body) || /\bgoto\b/.test(body))
        return;
    if (call.output) {
        const publish = new RegExp('\\*\\s*' + parameter + '\\s*=\\s*(' + ident + ')\\s*;\\s*return\\s+EFI_SUCCESS\\s*;\\s*$').exec(body);
        if (!publish || !reaches(body, publish.index) || publish[1] === 'NULL')
            return;
        object = publish[1];
        body = body.slice(0, publish.index);
        const clear = new RegExp('\\*\\s*' + parameter + '\\s*=\\s*NULL\\s*;', 'g');
        const clears = [...body.matchAll(clear)];
        if (clears.length !== 1 || !reaches(body, clears[0].index) ||
            /\breturn\b/.test(body.slice(0, clears[0].index)) ||
            new RegExp('\\b' + parameter + '\\b').test(body.replace(clear, '')) ||
            !new RegExp('\\b' + call.owner + '\\s*\\*\\s*' + object + '\\s*;').test(body) ||
            !new RegExp('\\b' + object + '\\s*=\\s*Allocate(?:Zero)?Pool\\s*\\(\\s*sizeof\\s*\\(\\s*(?:' +
                call.owner + '|\\*\\s*' + object + ')\\s*\\)\\s*\\)\\s*;').test(body) ||
            /\breturn\s+EFI_SUCCESS\b/.test(body))
            return;
    }
    else if (/\breturn\b/.test(body.replace(/\breturn\s*;\s*$/, '')))
        return;
    const copyPattern = new RegExp('\\bCopyMem\\s*\\(\\s*&\\s*\\(?\\s*' + object + '\\s*->\\s*(' + ident +
        ')\\s*\\)?\\s*,\\s*&\\s*(' + ident + ')\\s*,\\s*sizeof\\s*\\(([^()]+)\\)\\s*\\)\\s*;', 'g');
    const copies = [...body.matchAll(copyPattern)];
    const candidates = copies.filter(c => c[1] === call.field);
    if (candidates.length !== 1)
        return;
    const copy = candidates[0], size = compact(copy[3]);
    if (!types.has(size) && size !== object + '->' + call.field && size !== copy[2])
        return;
    const after = body.slice(copy.index + copy[0].length);
    if (touches(after, object, call.field, call.member))
        return;
    if (reaches(body, copy.index))
        return { instance: copy[2], helper: call.name };
    // Only conditional out-parameter factories: two exclusive arms initialize
    // different fields on the same record. The branch is reported, not chosen
    // as a runtime fact. The other arm must not write this installed field.
    if (!call.output || copies.length !== 2 || copies[0][1] === copies[1][1] || copies[0][2] === copies[1][2])
        return;
    const other = copies.find(c => c !== copy);
    if (touches(body.replace(copy[0], ''), object, call.field, call.member) &&
        touches(body.slice(Math.min(copy.index, other.index)).replace(copy[0], ''), object, call.field, call.member))
        return;
    const guard = branchGuard(body, copy.index, other.index);
    return guard ? { instance: copy[2], helper: call.name, guard } : undefined;
}
// Caller is responsible for collecting only source files in a compatible INF,
// then finding the typed template/table and callback body in that same INF.
function initializerTemplates(calls, text, types, sameFile) {
    if (!calls.length || !text.includes('CopyMem') || !calls.some(c => text.includes(c.name)))
        return [];
    const s = (0, implementationCore_1.cleaned)(text), original = (0, implementationCore_1.code)(text), scopes = (0, implementationCore_1.functionScopes)(s), hits = [];
    for (const call of calls) {
        if (definedMacro(original, call.name))
            continue;
        const definitions = scopes.filter(f => f.name === call.name);
        if (definitions.length !== 1)
            continue;
        const fn = definitions[0];
        if ((!sameFile && fn.internal) || fn.params.length !== call.arity || cpp(original.slice(fn.paramsStart, fn.end)))
            continue;
        const param = formal(s, fn, call);
        if (!param)
            continue;
        const hit = proof(s, fn, call, param, types);
        if (hit)
            hits.push(hit);
    }
    return hits;
}
//# sourceMappingURL=implementationInitializer.js.map