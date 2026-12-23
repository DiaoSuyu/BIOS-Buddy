"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.embeddedFields = embeddedFields;
exports.embeddedBindings = embeddedBindings;
exports.embeddedTemplate = embeddedTemplate;
exports.embeddedPpiRegistrations = embeddedPpiRegistrations;
const implementationCore_1 = require("./implementationCore");
const id = /^[A-Za-z_]\w*$/;
// Only a protocol stored by value occupies a nested initializer slot. A
// pointer to a protocol commonly refers to a consumer of the same interface.
function embeddedFields(text, type) {
    if (!id.test(type) || !text.includes(type))
        return [];
    const s = (0, implementationCore_1.code)(text);
    if (!new RegExp('\\b' + type + '\\s+[A-Za-z_]\\w*\\s*;').test(s))
        return [];
    const fields = [];
    for (const layout of (0, implementationCore_1.layouts)(text)) {
        for (const [index, field] of layout.fields.entries()) {
            if (!field.name)
                continue;
            const start = Math.max(s.lastIndexOf(';', field.pos), s.lastIndexOf('{', field.pos)) + 1;
            const decl = s.slice(start, field.pos).trim().replace(/^(?:CONST|const)\s+/, '');
            if (decl === type)
                fields.push({ owner: layout.type, field: field.name, index });
        }
    }
    return fields;
}
function installedField(expr) {
    const match = /^&(?:\(([^()]+)\)|([^()]+))$/.exec(expr.replace(/\s+/g, ''));
    if (!match)
        return;
    const path = /^([A-Za-z_]\w*)(->|\.)([A-Za-z_]\w*)$/.exec(match[1] ?? match[2]);
    return path && { base: path[1], access: path[2], field: path[3] };
}
function overwritten(s, base, field, member) {
    const key = member && id.test(member) ? member : '\\w+';
    const writes = new RegExp('\\b' + base + '\\s*(?:(?:->|\\.)\\s*' + field + '\\s*(?:\\.\\s*' + key + '\\s*)?)?=(?!=)', 'g');
    for (const hit of s.matchAll(writes)) {
        if (!/(?:->|\.)\s*$/.test(s.slice(0, hit.index)))
            return true;
    }
    return false;
}
// Reject a write in a block which has ended before the registration, or a
// single statement controlled by an unbraced if/loop.
function reachesUse(body, statement) {
    if (!/(?:^|[;{}])\s*$/.test(body.slice(0, statement)))
        return false;
    let depth = 0;
    for (const token of body.slice(statement).match(/[{}]/g) ?? []) {
        if (token === '{')
            depth++;
        else if (--depth < 0)
            return false;
    }
    return true;
}
// A write may be guarded by the same side-effect-free condition as installation.
// Only sibling braced ifs whose guard lvalue cannot be seen to change qualify.
function blockStack(s, end) {
    const stack = [];
    for (const m of s.slice(0, end).matchAll(/[{}]/g)) {
        if (m[0] === '{')
            stack.push(m.index);
        else
            stack.pop();
    }
    return stack;
}
function simpleGuard(s, brace) {
    const m = /\bif\s*\(\s*(!?\s*[A-Za-z_]\w*(?:\s*(?:->|\.)\s*[A-Za-z_]\w*)*)\s*(?:(==|!=)\s*(NULL|0|TRUE|FALSE))?\s*\)\s*$/.exec(s.slice(0, brace));
    if (!m || !/(?:^|[;{}])\s*$/.test(s.slice(0, m.index)))
        return;
    return { offset: m.index, lvalue: m[1].replace(/[!\s]/g, ''), condition: m[0].replace(/\s+/g, '') };
}
function unchangedGuard(text, lvalue) {
    // Mutations on error paths followed by an unconditional return cannot reach Install.
    const live = text.replace(/\bif\s*\(\s*[A-Za-z_]\w*(?:\s*(?:->|\.)\s*\w+)*(?:\s*(?:==|!=)\s*(?:NULL|0|TRUE|FALSE))?\s*\)\s*\{\s*(?:(?!if\b|for\b|while\b|switch\b)[A-Za-z_]\w*\s*\([^;{}]*\)\s*;\s*)*return(?:\s+[^;{}]*)?;\s*\}/g, ' ');
    if (/\b(?:goto|for|while|do|switch)\b/.test(live))
        return false;
    const parts = lvalue.split(/(->|\.)/);
    let prefix = '';
    for (let i = 0; i < parts.length; i += 2) {
        prefix += (i ? (parts[i - 1] === '.' ? '\\s*\\.\\s*' : '\\s*->\\s*') : '\\b') + parts[i] + '\\b';
        const op = '(?:=(?!=)|(?:[+\\-*/%&|^]|<<|>>)=|\\+\\+|--)';
        if (new RegExp(prefix + '\\s*' + op + '|(?:\\+\\+|--)\\s*' + prefix + '|&\\s*\\(*\\s*' + prefix + '(?!\\s*(?:\\.|->))').test(live))
            return false;
        if (i === 0 && parts.length > 1 && new RegExp(prefix + '(?!\\s*(?:\\.|->))').test(live))
            return false;
    }
    return true;
}
function assignmentReaches(body, at) {
    if (reachesUse(body, at))
        return true;
    if (!/(?:^|[;{}])\s*$/.test(body.slice(0, at)))
        return false;
    const lhs = blockStack(body, at), rhs = blockStack(body, body.length);
    if (!lhs.length || lhs.length !== rhs.length || lhs.slice(0, -1).some((v, i) => v !== rhs[i]))
        return false;
    const from = lhs[lhs.length - 1], to = rhs[rhs.length - 1];
    if (from >= to)
        return false;
    const a = simpleGuard(body, from), b = simpleGuard(body, to);
    return !!a && !!b && a.condition === b.condition && unchangedGuard(body.slice(from + 1, b.offset), a.lvalue);
}
function receiverOwner(s, scopes, scope, before, base, access) {
    const decl = new RegExp('\\b([A-Za-z_]\\w*)(\\s*\\*+\\s*|\\s+)' + base + '\\b(?=\\s*[,;)=])', 'g');
    const local = [...s.slice(scope.paramsStart, before).matchAll(decl)];
    const typed = (m) => m[2].includes('*') === (access === '->') ? m[1] : undefined;
    if (local.length)
        return local.length === 1 ? typed(local[0]) : undefined;
    if (access === '->')
        return;
    const global = [...s.slice(0, scope.paramsStart).matchAll(decl)].filter(m => !scopes.some(f => m.index >= f.paramsStart && m.index < f.end) &&
        /(?:^|[;}])\s*(?:(?:static|STATIC|CONST|const|GLOBAL_REMOVE_IF_UNREFERENCED)\s+)*$/.test(s.slice(0, m.index)));
    return global.length === 1 ? typed(global[0]) : undefined;
}
// Trace the exact object passed to InstallMultipleProtocolInterfaces. A copy
// made to an identically named local in another function is unrelated.
function embeddedBindings(text, fields, member, index, registrations) {
    if (!fields.length || !id.test(member) || !text.includes('='))
        return [];
    const s = (0, implementationCore_1.cleaned)(text), original = (0, implementationCore_1.code)(text);
    const hits = [];
    const owners = new Set(fields.map(f => f.owner).filter(owner => id.test(owner) && s.includes(owner)));
    if (!owners.size)
        return hits;
    const regs = (registrations ?? (0, implementationCore_1.findProtocolRegistrations)(text)).map(reg => ({ ...reg, path: installedField(reg.interfaceText) }));
    const scopes = (0, implementationCore_1.functionScopes)(s);
    // A driver may assign callbacks directly on the object it later installs,
    // e.g. Volume->VolumeInterface.OpenVolume = FatOpenVolume.
    for (const reg of regs) {
        const path = reg.path;
        if (!path)
            continue;
        const { base, field } = path;
        const scope = scopes.find(fn => fn.start <= reg.offset && reg.offset < fn.end);
        if (!scope)
            continue;
        const owner = receiverOwner(s, scopes, scope, reg.offset, base, path.access);
        if (!owner || !fields.some(f => f.owner === owner && f.field === field))
            continue;
        const body = s.slice(scope.start, reg.offset);
        const access = path.access === '.' ? '\\.' : '->';
        const write = new RegExp('\\b' + base + '\\s*' + access + '\\s*' + field + '\\s*\\.\\s*' + member +
            '\\s*=\\s*&?\\s*([A-Za-z_]\\w*)\\s*;', 'g');
        const assignments = [...body.matchAll(write)];
        if (assignments.length !== 1)
            continue;
        const assignment = assignments[0], name = assignment[1];
        const start = assignment.index;
        if (name === 'NULL' || !assignmentReaches(body, start) ||
            original.slice(scope.start + start, reg.offset).includes('#') ||
            overwritten(body.slice(start + assignment[0].length), base, field, member))
            continue;
        hits.push({ name, offset: scope.start + start + assignment[0].lastIndexOf(name), instance: base + path.access + field, guid: reg.guid, registrationOffset: reg.offset });
    }
    const declarations = /\b([A-Za-z_]\w*)\s+(?:(?:CONST|const)\s+)?([A-Za-z_]\w*)\s*=\s*\{/g;
    for (const m of s.matchAll(declarations)) {
        const [, owner, instance] = m;
        if (!owners.has(owner))
            continue;
        const start = m.index + m[0].length - 1, end = (0, implementationCore_1.closeOf)(s, start);
        if (end < 0 || original.slice(start, end).includes('#'))
            continue;
        const parts = (0, implementationCore_1.split)(s, start + 1, end, ',');
        const named = parts.some(([a, b]) => /^\s*\./.test(s.slice(a, b)));
        const local = scopes.find(f => f.start <= start && start < f.end);
        for (const f of fields) {
            if (f.owner !== owner || !id.test(f.field))
                continue;
            // Conflicting struct layouts make ordinal matching ambiguous.
            if (!named && fields.some(other => other.owner === owner &&
                ((other.field === f.field) !== (other.index === f.index))))
                continue;
            const matches = parts.flatMap(([a, b], i) => {
                if (!named && i !== f.index)
                    return [];
                const init = /^\s*(?:\.\s*(\w+)\s*=\s*)?\{/.exec(s.slice(a, b));
                return init && (!named || init[1] === f.field) ? [a + init[0].length - 1] : [];
            });
            if (matches.length !== 1)
                continue;
            const slots = (0, implementationCore_1.tableSlots)(original, s, matches[0]).filter(slot => slot.member ? slot.member === member :
                index !== undefined && slot.index === index);
            if (slots.length !== 1)
                continue;
            const { name, offset } = slots[0];
            const result = { name, offset, instance: instance + '.' + f.field };
            const proofs = new Map();
            for (const reg of regs) {
                const path = reg.path;
                if (!path || path.field !== f.field)
                    continue;
                const scope = scopes.find(fn => fn.start <= reg.offset && reg.offset < fn.end);
                if (!scope || (local && (scope !== local || reg.offset < end)))
                    continue;
                const before = s.slice(local ? end : scope.start, reg.offset);
                if (path.access === '.') {
                    if (path.base !== instance || overwritten(before, instance, f.field, member))
                        continue;
                    if (!local && new RegExp('\\b' + owner + '\\s+' + instance + '\\b').test(before))
                        continue;
                }
                else {
                    const copy = new RegExp('\\b' + path.base + '\\s*=\\s*AllocateCopyPool\\s*\\(\\s*sizeof\\s*\\(\\s*(?:' +
                        owner + '|' + instance + ')\\s*\\)\\s*,\\s*&\\s*' + instance + '\\s*\\)', 'g');
                    const copies = [...before.matchAll(copy)];
                    if (copies.length !== 1 || !reachesUse(before, copies[0].index) ||
                        overwritten(before.slice(copies[0].index + copies[0][0].length), path.base, f.field, member))
                        continue;
                    if (!new RegExp('\\b' + owner + '\\s*\\*\\s*' + path.base + '\\b').test(s.slice(scope.paramsStart, reg.offset)))
                        continue;
                }
                proofs.set(reg.guid + ':' + reg.offset, { ...result, guid: reg.guid, registrationOffset: reg.offset });
            }
            if (proofs.size)
                hits.push(...proofs.values());
            else
                hits.push(result);
        }
    }
    return hits;
}
// Match copies of whole interface tables. The source table must still be
// resolved by type and by the installing module in the finder.
function copiedTable(body, base, access, field, type, member) {
    const target = base + access + field;
    const copies = /\bCopyMem\s*\(\s*(&\s*\(?\s*\w+\s*(?:\.|->)\s*\w+\s*\)?|\w+)\s*,\s*&\s*([A-Za-z_]\w*)\s*,\s*sizeof\s*\(([^()]+)\)\s*\)/g;
    const tables = [];
    for (const copy of body.matchAll(copies)) {
        const [, dest, source, size] = copy;
        const path = installedField(dest);
        if (path) {
            if (path.base !== base || path.access !== access || path.field !== field)
                continue;
        }
        else {
            if (!id.test(dest))
                continue;
            const alias = new RegExp('\\b' + dest + '\\s*=\\s*&\\s*' + base + '\\s*' + (access === '.' ? '\\.' : '->') + '\\s*' + field + '\\s*;', 'g');
            const prefix = body.slice(0, copy.index);
            const aliases = [...prefix.matchAll(alias)];
            if (aliases.length !== 1 || !reachesUse(prefix, aliases[0].index) ||
                overwritten(prefix.slice(aliases[0].index + aliases[0][0].length), dest, field))
                continue;
        }
        if (!reachesUse(body, copy.index))
            return;
        if (![type, target, source].includes(size.replace(/\s+/g, '')))
            return;
        const remaining = body.slice(copy.index + copy[0].length);
        if (overwritten(remaining, base, field, member))
            return;
        if (!path && member && id.test(member) && new RegExp('\\b' + dest + '\\s*->\\s*' + member + '\\s*=(?!=)').test(remaining))
            return;
        tables.push(source);
    }
    return tables.length === 1 ? tables[0] : undefined;
}
function localInitializer(s, original, scopes, scope, offset, base, field, type, member) {
    const body = s.slice(scope.start, offset);
    if (!body.includes(base) || original.slice(scope.start, offset).includes('#'))
        return;
    const owner = receiverOwner(s, scopes, scope, offset, base, '->');
    if (!owner)
        return;
    const helpers = new Map();
    for (const fn of scopes) {
        if (fn !== scope)
            helpers.set(fn.name, [...(helpers.get(fn.name) ?? []), fn]);
    }
    // A direct call, not a function-pointer call, macro, or nested expression.
    const calls = /(?:^|(?<=[;{}]))\s*(?:([A-Za-z_]\w*)\s*=\s*)?([A-Za-z_]\w*)\s*\(([^();{}]*)\)\s*;/g;
    const hits = [];
    for (const call of body.matchAll(calls)) {
        const definitions = helpers.get(call[2]);
        if (definitions?.length !== 1)
            continue;
        const fn = definitions[0], args = call[3].split(',').map(a => a.replace(/\s/g, ''));
        const slots = args.flatMap((a, i) => a === base || a === '&' + base ? [i] : []);
        if (args.length !== fn.params.length || slots.length !== 1)
            continue;
        const slot = slots[0], param = fn.params[slot], output = args[slot][0] === '&';
        if (!id.test(param) || !reachesUse(body, call.index) ||
            /\bgoto\b/.test(body.slice(0, call.index)) ||
            new RegExp('^\\s*#\\s*define\\s+' + fn.name + '\\b', 'm').test(original))
            continue;
        const decl = new RegExp('\\b' + owner + '\\s*' + (output ? '\\*\\s*\\*' : '\\*') + '\\s*' + param + '\\s*(?=[,)])');
        if (!decl.test(s.slice(fn.paramsStart, fn.start)) || original.slice(fn.start, fn.end).includes('#'))
            continue;
        const after = body.slice(call.index + call[0].length);
        if (overwritten(after, base, field, member) ||
            new RegExp('(?:^|[^&])&\\s*' + base + '\\b(?!\\s*->)|(?:[(,])\\s*' + base + '\\s*[,)]|&\\s*' + base + '\\s*->\\s*' + field + '\\b').test(after))
            continue;
        let init = s.slice(fn.start, fn.end), object = param;
        if (/\bgoto\b/.test(init))
            continue;
        if (output) {
            // An unchecked failed factory may leave a stale pointer.
            const status = call[1];
            if (!status || !new RegExp('^\\s*if\\s*\\(\\s*EFI_ERROR\\s*\\(\\s*' + status +
                '\\s*\\)\\s*\\)\\s*\\{\\s*return\\s+' + status + '\\s*;\\s*\\}').test(after))
                continue;
            const publish = new RegExp('\\*\\s*' + param + '\\s*=\\s*(\\w+)\\s*;\\s*return\\s+EFI_SUCCESS\\s*;\\s*$').exec(init);
            if (!publish || !id.test(publish[1]) || publish[1] === 'NULL' || !reachesUse(init, publish.index))
                continue;
            object = publish[1];
            init = init.slice(0, publish.index);
            // No alternate publishing path, no escaping the output pointer.
            const clear = new RegExp('\\*\\s*' + param + '\\s*=\\s*NULL\\s*;', 'g');
            if (new RegExp('\\b' + param + '\\b').test(init.replace(clear, '')) ||
                !new RegExp('\\b' + owner + '\\s*\\*\\s*' + object + '\\s*;').test(init) ||
                /\breturn\s+EFI_SUCCESS\b/.test(init))
                continue;
        }
        else {
            // Limit ordinary in-place initializers to procedures which cannot
            // return early before the copy, even when a caller ignores status.
            if (call[1] || /\breturn\b/.test(init.replace(/\breturn\s*;\s*$/, '')))
                continue;
        }
        const table = copiedTable(init, object, '->', field, type, member);
        if (table)
            hits.push(table);
    }
    return hits.length === 1 ? hits[0] : undefined;
}
function embeddedTemplate(text, interfaceText, offset, type, sibling, member) {
    const path = installedField(interfaceText);
    if (!path || !id.test(type) || !(sibling ?? text).includes('CopyMem'))
        return;
    const s = (0, implementationCore_1.cleaned)(text);
    const scopes = (0, implementationCore_1.functionScopes)(s);
    const scope = scopes.find(fn => fn.start <= offset && offset < fn.end);
    if (!scope)
        return;
    const body = s.slice(scope.start, offset);
    if (!sibling)
        return copiedTable(body, path.base, path.access, path.field, type, member) ??
            (path.access === '->' ? localInitializer(s, (0, implementationCore_1.code)(text), scopes, scope, offset, path.base, path.field, type, member) : undefined);
    if (path.access !== '->')
        return;
    // Accept only a direct, single-argument initializer for the installed
    // container, with an externally visible definition in the same INF.
    const helper = (0, implementationCore_1.cleaned)(sibling);
    const templates = [];
    for (const fn of (0, implementationCore_1.functionScopes)(helper)) {
        if (fn.internal || fn.params.length !== 1 || !id.test(fn.params[0]))
            continue;
        const call = new RegExp('\\b' + fn.name + '\\s*\\(\\s*' + path.base + '\\s*\\)\\s*;', 'g');
        const calls = [...body.matchAll(call)];
        if (calls.length !== 1 || !reachesUse(body, calls[0].index) ||
            overwritten(body.slice(calls[0].index + calls[0][0].length), path.base, path.field, member))
            continue;
        const owner = new RegExp('\\b([A-Za-z_]\\w*)\\s*\\*\\s*' + fn.params[0] + '\\b').exec(helper.slice(fn.paramsStart, fn.start))?.[1];
        if (!owner || !new RegExp('\\b' + owner + '\\s*\\*\\s*' + path.base + '\\b').test(s.slice(scope.paramsStart, offset)))
            continue;
        const table = copiedTable(helper.slice(fn.start, fn.end), fn.params[0], path.access, path.field, type, member);
        if (table)
            templates.push(table);
    }
    return templates.length === 1 ? templates[0] : undefined;
}
const ppiDescriptor = 'EFI_PEI_PPI_DESCRIPTOR';
function ppiAddress(expr) {
    // EDK II's descriptor stores the typed interface behind VOID *.
    return expr.trim().replace(/^\(\s*(?:VOID|void)\s*\*\s*\)\s*/, '');
}
function descriptorInit(original, s, start) {
    const end = (0, implementationCore_1.closeOf)(s, start);
    if (end < 0 || original.slice(start, end).includes('#'))
        return;
    const fields = (0, implementationCore_1.split)(s, start + 1, end, ',').map(([a, b]) => s.slice(a, b).trim());
    const named = fields.some(x => x.startsWith('.'));
    if (fields.length !== 3)
        return;
    const get = (field, i) => named
        ? fields.map(f => new RegExp('^\\.\\s*' + field + '\\s*=\\s*(.*)$', 's').exec(f)?.[1]).find(Boolean)
        : fields[i];
    return { Flags: get('Flags', 0), Guid: get('Guid', 1), Ppi: get('Ppi', 2) };
}
function ownerTemplates(owner) {
    return new RegExp('\\b' + owner + '\\s+(?:(?:CONST|const)\\s+)?([A-Za-z_]\\w*)\\s*(\\[[^\\]\\r\\n]*\\])?\\s*=\\s*\\{', 'g');
}
function fieldInitializer(s, start, index, name) {
    const end = (0, implementationCore_1.closeOf)(s, start);
    if (end < 0)
        return;
    const parts = (0, implementationCore_1.split)(s, start + 1, end, ',');
    const named = parts.some(([a, b]) => /^\s*\./.test(s.slice(a, b)));
    const selected = parts.flatMap(([a, b], i) => {
        if (!named && i !== index)
            return [];
        const m = /^\s*(?:\.\s*(\w+)\s*=\s*)?\{/.exec(s.slice(a, b));
        return m && (!named || m[1] === name) ? [a + m[0].length - 1] : [];
    });
    return selected.length === 1 ? selected[0] : undefined;
}
// A PEIM may construct descriptors in its private record. Trace the exact
// descriptor passed to InstallPpi, and only continue into adjacent entries
// whose by-value type and ordinal are visible in the provider's private layout.
function embeddedPpiRegistrations(text, fields) {
    if (!fields.length || !text.includes('InstallPpi'))
        return [];
    const s = (0, implementationCore_1.cleaned)(text), original = (0, implementationCore_1.code)(text), scopes = (0, implementationCore_1.functionScopes)(s), hits = [];
    const templates = [...s.matchAll(ownerTemplates(ppiDescriptor))];
    const calls = /(\bPeiServices(?:Re)?[Ii]nstallPpi|->\s*(?:Re)?[Ii]nstallPpi)\s*\(/g;
    for (const call of s.matchAll(calls)) {
        const offset = call.index, start = offset + call[0].length - 1, end = (0, implementationCore_1.closeOf)(s, start);
        if (end < 0)
            continue;
        const reinstall = /reinstall/i.test(call[1]);
        const args = (0, implementationCore_1.split)(s, start + 1, end, ',').map(([a, b]) => s.slice(a, b).trim());
        if (args.length !== (call[1].startsWith('->') ? 2 : 1) + (reinstall ? 1 : 0))
            continue;
        const path = installedField(args[args.length - 1]);
        const scope = scopes.find(fn => fn.start <= offset && offset < fn.end);
        if (!path || !scope)
            continue;
        const owner = receiverOwner(s, scopes, scope, offset, path.base, path.access);
        const specs = fields.filter(f => f.owner === owner);
        if (!owner || !specs.length)
            continue;
        const exact = new Map(), indices = new Map();
        let conflicted = false;
        for (const f of specs) {
            if ((exact.has(f.index) && exact.get(f.index) !== f.field) ||
                (indices.has(f.field) && indices.get(f.field) !== f.index))
                conflicted = true;
            exact.set(f.index, f.field);
            indices.set(f.field, f.index);
        }
        if (conflicted || !indices.has(path.field))
            continue;
        const body = s.slice(scope.start, offset), access = path.access === '.' ? '\\.' : '->';
        // Installer may share a body with fallback branches; a copy must reach
        // this use in the same block or an outer one.
        const alloc = new RegExp('\\b' + path.base + '\\s*=\\s*AllocateCopyPool\\s*\\(\\s*sizeof\\s*\\(\\s*' + owner +
            '\\s*\\)\\s*,\\s*&\\s*([A-Za-z_]\\w*)\\s*\\)\\s*;', 'g');
        const allocate = [...body.matchAll(alloc)];
        let aggregate;
        if (allocate.length === 1 && reachesUse(body, allocate[0].index)) {
            const name = allocate[0][1];
            const declarations = [...s.matchAll(ownerTemplates(owner))]
                .filter(d => d[1] === name && !d[2] && d.index < scope.start && !scopes.some(f => f.start <= d.index && d.index < f.end));
            if (declarations.length === 1) {
                const begin = declarations[0].index + declarations[0][0].length - 1, close = (0, implementationCore_1.closeOf)(s, begin);
                if (close >= 0 && !original.slice(begin, close).includes('#'))
                    aggregate = { at: allocate[0].index, start: begin };
            }
        }
        const found = [];
        let terminated = false;
        const first = indices.get(path.field);
        for (let i = first; i < first + 12; i++) {
            const field = exact.get(i);
            if (!field)
                break;
            const label = '\\b' + path.base + '\\s*' + access + '\\s*' + field + '\\b';
            const writes = [...body.matchAll(new RegExp(label + '\\s*\\.\\s*(Flags|Guid|Ppi)\\s*=(?!=)\\s*([^;]+);', 'g'))];
            const copies = [...body.matchAll(new RegExp('\\bCopyMem\\s*\\(\\s*&\\s*\\(?\\s*' + label +
                    '\\s*\\)?\\s*,\\s*&\\s*([A-Za-z_]\\w*)(?:\\s*\\[\\s*(\\d+)\\s*\\])?\\s*,\\s*sizeof\\s*\\(\\s*' +
                    ppiDescriptor + '\\s*\\)\\s*\\)\\s*;', 'g'))];
            if (copies.length > 1)
                break;
            let row, lower = 0;
            if (copies.length === 1) {
                const copy = copies[0];
                lower = copy.index;
                if (!reachesUse(body, lower))
                    break;
                const declarations = templates.filter(d => d[1] === copy[1] && !!d[2] === (copy[2] !== undefined) &&
                    d.index < scope.start && !scopes.some(f => f.start <= d.index && d.index < f.end));
                if (declarations.length !== 1)
                    break;
                let begin = declarations[0].index + declarations[0][0].length - 1;
                if (copy[2] !== undefined) {
                    const close = (0, implementationCore_1.closeOf)(s, begin);
                    if (close < 0 || original.slice(begin, close).includes('#'))
                        break;
                    const part = (0, implementationCore_1.split)(s, begin + 1, close, ',')[Number(copy[2])];
                    const brace = part ? /^\s*\{/.exec(s.slice(...part)) : undefined;
                    if (!brace)
                        break;
                    begin = part[0] + brace[0].length - 1;
                }
                row = descriptorInit(original, s, begin);
                if (!row)
                    break;
            }
            else if (aggregate) {
                lower = aggregate.at;
                const begin = fieldInitializer(s, aggregate.start, i, field);
                if (begin !== undefined)
                    row = descriptorInit(original, s, begin);
            }
            const live = writes.filter(w => w.index >= lower);
            if (!row && !live.length)
                break;
            const since = lower || live[0]?.index || 0, tail = body.slice(since);
            if (original.slice(scope.start + since, offset).includes('#') ||
                !live.every(w => reachesUse(body, w.index)) ||
                new Set(live.map(w => w[1])).size !== live.length ||
                new RegExp(label + '\\s*=(?!=)').test(tail) ||
                new RegExp('&\\s*\\(?\\s*' + label + '\\b').test(tail.replace(copies[0]?.[0] ?? '\u0000', '')) ||
                overwritten(tail.slice(Math.max(0, allocate[0] ? allocate[0].index + allocate[0][0].length - since : 0)), path.base, field, '__unused__'))
                break;
            row ?? (row = { Flags: undefined, Guid: undefined, Ppi: undefined });
            for (const w of live)
                row[w[1]] = w[2].trim();
            const flags = (row.Flags ?? '').replace(/[()\s]/g, '').split('|');
            const ppiFlag = 'EFI_PEI_PPI_DESCRIPTOR_PPI', lastFlag = 'EFI_PEI_PPI_DESCRIPTOR_TERMINATE_LIST';
            const guid = (0, implementationCore_1.addressOf)(row.Guid ?? ''), iface = ppiAddress(row.Ppi ?? '');
            if (!guid || !flags.includes(ppiFlag) || !flags.every(f => f === ppiFlag || f === lastFlag) ||
                !(installedField(iface) || (0, implementationCore_1.addressOf)(iface)))
                break;
            found.push({ guid, offset, interfaceText: iface, marker: false });
            if (reinstall || flags.includes(lastFlag)) {
                terminated = true;
                break;
            }
        }
        if (terminated)
            hits.push(...found);
    }
    return hits;
}
//# sourceMappingURL=implementationEmbedded.js.map