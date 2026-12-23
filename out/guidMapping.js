"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.GuidMap = void 0;
exports.guidValue = guidValue;
exports.guidDefinitions = guidDefinitions;
const implementationCore_1 = require("./implementationCore");
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
// EFI_GUID has three integer fields followed by eight bytes. C source is already
// in field order, so do not reverse the first three fields as for a binary dump.
function guidValue(input) {
    return parseGuid(input, false);
}
function parseGuid(input, masked) {
    let s = input.trim();
    if (uuid.test(s))
        return s.toUpperCase();
    if (!s.startsWith('{') || !s.endsWith('}'))
        return;
    s = (masked ? s : (0, implementationCore_1.code)(s)).replace(/\\\r?\n/g, ' ').slice(1, -1).trim().replace(/,$/, '').trim();
    if (uuid.test(s))
        return s.toUpperCase();
    if (s.includes('{')) {
        const nested = /^([^{}]+),\s*\{([^{}]+)\}$/.exec(s);
        if (!nested || nested[1].split(',').length !== 3)
            return;
        s = nested[1] + ',' + nested[2].trim().replace(/,$/, '');
    }
    const values = s.split(',').map(x => x.trim());
    if (values.length !== 11)
        return;
    const fields = [];
    for (const [i, raw] of values.entries()) {
        const token = /^(0x[0-9a-f]+|[0-9]+)(?:u(?:ll?)?|ll?u?)?$/i.exec(raw)?.[1];
        if (!token)
            return;
        const n = /^0\d/.test(token) ? (/^[0-7]+$/.test(token) ? parseInt(token, 8) : NaN) : Number(token);
        const width = i === 0 ? 8 : i < 3 ? 4 : 2;
        if (!Number.isInteger(n) || n >= 16 ** width)
            return;
        fields.push(n.toString(16).toUpperCase().padStart(width, '0'));
    }
    return [fields[0], fields[1], fields[2], fields.slice(3, 5).join(''), fields.slice(5).join('')].join('-');
}
// Use literal starts to skip non-declarations. The sticky recognizers keep the
// same lexical shape and consume each definition once, in source order.
function* cAssignments(s) {
    const starts = /#\s*define\b|\b(?:EFI_GUID|GUID)\b/g;
    const macro = /#\s*define[ \t]+([A-Za-z_]\w*)[ \t]+([^\r\n]+)/y;
    const declaration = /(?:EFI_GUID|GUID)\s+(?:(?:CONST|const)\s+)?([A-Za-z_]\w*)\s*=\s*([^;=]{1,1024});/y;
    for (let token = starts.exec(s); token; token = starts.exec(s)) {
        const pos = token.index;
        const re = s[pos] === '#' ? macro : declaration;
        if (re === macro) {
            let left = pos;
            while (left && (s[left - 1] === ' ' || s[left - 1] === '\t'))
                left--;
            if (left && !/[\r\n\u2028\u2029]/.test(s[left - 1]))
                continue;
        }
        re.lastIndex = pos;
        const match = re.exec(s);
        if (!match)
            continue;
        starts.lastIndex = re.lastIndex;
        yield { match, macro: re === macro };
    }
}
function* guidDefinitions(file, text) {
    const dec = /\.dec$/i.test(file.toString());
    const clean = dec ? text.replace(/#[^\r\n]*/g, m => ' '.repeat(m.length)) : (0, implementationCore_1.code)(text);
    // Remove continuations without shifting the original line numbers.
    const s = clean.replace(/\\\r?\n/g, m => ' '.repeat(m.length));
    const assignments = dec ? s.matchAll(/^\s*(?:\[([^\]\r\n]+)\]|([a-z_]\w*)\s*=\s*(\{[^;=]{1,512}?\}(?:\s*\})?|[^\r\n]+))/gim) : cAssignments(s);
    let section = '';
    let line = 0, nextLine = clean.indexOf('\n');
    for (const entry of assignments) {
        const m = 'match' in entry ? entry.match : entry;
        const macro = 'match' in entry && entry.macro;
        if (dec && m[1]) {
            section = m[1].trim().split(/[.,]/)[0].toLowerCase();
            continue;
        }
        if (dec && !['ppis', 'protocols', 'guids'].includes(section))
            continue;
        const name = dec ? m[2] : m[1];
        const raw = (dec ? m[3] : m[2]).trim();
        const literal = parseGuid(raw, !dec);
        const alias = /^\(?\s*([A-Za-z_]\w*)\s*\)?$/.exec(raw)?.[1];
        if (!literal && (!alias || (macro && !/guid/i.test(name + alias))))
            continue;
        const pos = m.index + m[0].indexOf(name);
        while (nextLine >= 0 && nextLine < pos) {
            line++;
            nextLine = clean.indexOf('\n', nextLine + 1);
        }
        const kind = section === 'ppis' ? 'ppi' : section === 'protocols' ? 'protocol' : undefined;
        const column = pos - clean.lastIndexOf('\n', pos - 1) - 1;
        yield { file, line, column, start: pos, end: m.index + m[0].trimEnd().length, name, target: literal ?? alias, kind };
    }
}
// Resolve only unambiguous values. Identical names can be defined differently
// in multiple platforms, and generated files commonly repeat the same value.
class GuidMap {
    constructor() {
        this.records = new Map();
        this.values = new Map();
        this.byValue = new Map();
        this.indexed = false;
    }
    add(file, text) {
        if (this.indexed) {
            this.values.clear();
            this.byValue.clear();
            this.indexed = false;
        }
        for (const def of guidDefinitions(file, text)) {
            const list = this.records.get(def.name) ?? [];
            if (/AutoGen\.c$/i.test(file.toString()) && list.some(d => d.target === def.target && /AutoGen\.c$/i.test(d.file.toString())))
                continue;
            list.push(def);
            this.records.set(def.name, list);
        }
    }
    index() {
        if (this.indexed)
            return;
        for (const name of this.records.keys()) {
            const seen = new Set();
            const values = new Set();
            const queue = [name];
            while (queue.length && seen.size < 64) {
                const id = queue.pop();
                if (seen.has(id))
                    continue;
                seen.add(id);
                for (const d of this.records.get(id) ?? []) {
                    if (uuid.test(d.target))
                        values.add(d.target);
                    else
                        queue.push(d.target);
                }
            }
            if (queue.length)
                continue;
            this.values.set(name, values);
            if (values.size !== 1)
                continue;
            const value = [...values][0];
            const group = this.byValue.get(value) ?? [];
            group.push(name);
            this.byValue.set(value, group);
        }
        this.indexed = true;
    }
    resolve(query, kind) {
        this.index();
        const direct = guidValue(query);
        const values = this.values.get(query);
        const ambiguous = !!values && values.size > 1;
        const value = direct ?? (values?.size === 1 ? [...values][0] : undefined);
        const kinds = new Set(this.records.get(query)?.map(d => d.kind).filter(Boolean));
        const domain = kind ?? (kinds.size === 1 ? [...kinds][0] : undefined);
        const names = (value ? this.byValue.get(value) ?? [] : [query]).filter(name => {
            const declared = this.records.get(name)?.filter(d => d.kind) ?? [];
            return !domain || !declared.length || declared.some(d => d.kind === domain);
        });
        return { value, ambiguous, domain, names, definitions: names.flatMap(n => this.records.get(n) ?? []) };
    }
}
exports.GuidMap = GuidMap;
//# sourceMappingURL=guidMapping.js.map