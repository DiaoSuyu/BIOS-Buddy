"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.includeGuardStart = includeGuardStart;
exports.macroIncludes = macroIncludes;
exports.macroDefinitions = macroDefinitions;
const implementationCore_1 = require("./implementationCore");
const id = /^[A-Za-z_]\w*$/;
function directives(text) {
    const masked = (0, implementationCore_1.code)(text), out = [];
    const re = /^[ \t]*#[ \t]*([A-Za-z_]\w*)\b/gm;
    for (let m = re.exec(masked); m; m = re.exec(masked)) {
        let end = masked.indexOf('\n', re.lastIndex);
        if (end < 0)
            end = masked.length;
        // Keep offsets in the original text. A physical continuation is not a
        // separate directive, even if its next line starts with a hash.
        while (end < masked.length && /\\\r?$/.test(masked.slice(re.lastIndex, end))) {
            const next = masked.indexOf('\n', end + 1);
            end = next < 0 ? masked.length : next;
        }
        out.push({ kind: m[1], args: masked.slice(re.lastIndex, end), offset: re.lastIndex, end });
        re.lastIndex = end;
    }
    return { masked, out };
}
function includeGuardIndex(masked, out) {
    const first = out.findIndex(d => d.kind !== 'pragma');
    const outer = out[first], last = out[out.length - 1];
    const guard = outer?.kind === 'ifndef' ? outer.args.trim() :
        outer?.kind === 'if' ? /^!\s*defined\s*\(?\s*([A-Za-z_]\w*)\s*\)?\s*$/.exec(outer.args.trim())?.[1] : undefined;
    let envelope = false;
    if (guard && id.test(guard) && last?.kind === 'endif' && !masked.slice(last.end).trim() &&
        out[first + 1]?.kind === 'define' && out[first + 1].args.trim() === guard &&
        !masked.slice(0, outer.offset).replace(/^[ \t]*#.*$/gm, '').trim()) {
        let depth = 0;
        envelope = out.slice(first).every((d, i, items) => {
            if (/^if(?:ndef|def)?$/.test(d.kind))
                depth++;
            else if (d.kind === 'endif')
                depth--;
            else if (/^(?:else|elif)$/.test(d.kind) && depth === 1)
                return false;
            return i === items.length - 1 ? depth === 0 : depth > 0;
        });
    }
    return envelope ? first : -1;
}
function includeGuardStart(text) {
    const { masked, out } = directives(text);
    return out[includeGuardIndex(masked, out)]?.offset;
}
function* conditions(text) {
    const { masked, out } = directives(text);
    const guard = includeGuardIndex(masked, out);
    let depth = 0;
    for (const [i, d] of out.entries()) {
        if (/^if(?:ndef|def)?$/.test(d.kind))
            depth++;
        else if (d.kind === 'endif')
            depth = Math.max(0, depth - 1);
        else
            yield { directive: d, conditional: depth > (guard >= 0 && i > guard ? 1 : 0) };
    }
}
function macroIncludes(text, before = Infinity) {
    const includes = [];
    for (const { directive: d, conditional } of conditions(text)) {
        if (d.kind !== 'include' || d.offset >= before)
            continue;
        const raw = text.slice(d.offset, d.end);
        const match = /^\s*(?:<([\w./-]+)>|"([\w./-]+)")/.exec(raw);
        const path = match?.[1] ?? match?.[2];
        if (!path || path.startsWith('/') || path.split('/').includes('..'))
            continue;
        includes.push({ path, quoted: !!match?.[2], conditional });
    }
    return includes;
}
// Deliberately recognize less than a C preprocessor. A tail call is provable
// when it consumes the parameters, in order, exactly once; extra fixed
// arguments may be simple constants. No fragments, operators, token-pasting,
// stringizing, argument rewriting, or multiple possible callees.
function forward(name, body) {
    const signature = /^\(([^()]*)\)/.exec(body);
    if (!signature)
        return;
    const params = signature[1].trim() ? signature[1].split(',').map(s => s.trim()) : [];
    if (!params.every((p, i) => id.test(p) || (p === '...' && i === params.length - 1)) ||
        new Set(params).size !== params.length)
        return;
    const wanted = params.map(p => p === '...' ? '__VA_ARGS__' : p);
    let rhs = body.slice(signature[0].length).trim();
    while (rhs.startsWith('(') && (0, implementationCore_1.closeOf)(rhs, 0) === rhs.length - 1)
        rhs = rhs.slice(1, -1).trim();
    const callee = /^([A-Za-z_]\w*)\s*\(/.exec(rhs);
    if (!callee || callee[1] === name)
        return;
    const open = callee[0].length - 1, end = (0, implementationCore_1.closeOf)(rhs, open);
    if (end !== rhs.length - 1)
        return;
    const args = (0, implementationCore_1.split)(rhs, open + 1, end, ',').map(([a, b]) => rhs.slice(a, b).trim());
    // split() drops a trailing empty token; reject malformed or empty arguments.
    if (/,\s*$/.test(rhs.slice(open + 1, end)) || args.some(a => !a))
        return;
    let next = 0;
    for (const a of args) {
        if (wanted.includes(a)) {
            if (a !== wanted[next++])
                return;
        }
        else if (!/^(?:NULL|TRUE|FALSE|[+-]?(?:0x[\da-fA-F]+|[0-9]+)[uUlL]*)$/.test(a))
            return;
    }
    return next === wanted.length ? callee[1] : undefined;
}
function macroDefinitions(text, name, before = Infinity) {
    if (!id.test(name) || !text.includes(name) || !text.includes('#'))
        return { definitions: [], changed: false };
    const hits = [];
    let changed = false;
    for (const { directive: d, conditional } of conditions(text)) {
        if (d.offset > before || (d.kind !== 'define' && d.kind !== 'undef'))
            continue;
        const key = /^\s*([A-Za-z_]\w*)/.exec(d.args);
        if (key?.[1] !== name)
            continue;
        changed = true;
        if (d.kind === 'undef') {
            if (conditional)
                for (const hit of hits)
                    Object.assign(hit, { conditional: true, forwarding: undefined });
            else
                hits.length = 0;
            continue;
        }
        // Use the raw replacement so an argument such as "quoted" cannot
        // disappear when masking comments/strings for directive discovery.
        const rhs = text.slice(d.offset + key[0].length, d.end).replace(/\\\r?\n/g, ' ');
        hits.push({ offset: d.offset + key[0].lastIndexOf(name), conditional,
            forwarding: conditional ? undefined : forward(name, rhs) });
    }
    return { definitions: hits, changed };
}
//# sourceMappingURL=implementationMacro.js.map