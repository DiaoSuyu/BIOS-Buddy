"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.code = code;
exports.cleaned = cleaned;
exports.closeOf = closeOf;
exports.split = split;
exports.findCBodies = findCBodies;
exports.memberAt = memberAt;
exports.memberInType = memberInType;
exports.layouts = layouts;
exports.callback = callback;
exports.tableSlots = tableSlots;
exports.protocolTables = protocolTables;
exports.findBindings = findBindings;
exports.findProtocolRegistrations = findProtocolRegistrations;
exports.findMarkerInstalls = findMarkerInstalls;
exports.receiverType = receiverType;
exports.memberAccess = memberAccess;
exports.externInterfaceType = externInterfaceType;
exports.interfaceFieldType = interfaceFieldType;
exports.addressOf = addressOf;
exports.findPpiLookups = findPpiLookups;
exports.findGuidLookups = findGuidLookups;
exports.findInstalledPpis = findInstalledPpis;
exports.functionScopes = functionScopes;
exports.functionBodies = functionBodies;
exports.getterContext = getterContext;
exports.forwardedLookups = forwardedLookups;
exports.receiverContext = receiverContext;
exports.isPpiType = isPpiType;
exports.interfaceAlias = interfaceAlias;
exports.peiServiceDereference = peiServiceDereference;
exports.hasCPrototype = hasCPrototype;
exports.sameHandleOwnership = sameHandleOwnership;
exports.handleRecoveryField = handleRecoveryField;
exports.sameHandleRegistration = sameHandleRegistration;
exports.typedReceiverPath = typedReceiverPath;
exports.resolveReceiverPath = resolveReceiverPath;
exports.receiverPathLookups = receiverPathLookups;
const identifier = '[A-Za-z_]\\w*';
const isId = /^[A-Za-z_]\w*$/;
const blank = (s) => s.replace(/[^\r\n]+/g, run => ' '.repeat(run.length));
function maskCode(text) {
    return text.replace(/\/\*[\s\S]*?(?:\*\/|$)|\/\/(?:\\\r?\n|[^\r\n])*|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'/g, blank);
}
const recentSource = [];
function lex(text) {
    const cacheable = text.length >= 512 && text.length <= 256 * 1024;
    if (cacheable) {
        const at = recentSource.findIndex(v => v.text === text);
        if (at >= 0) {
            const cached = recentSource[at];
            if (at) {
                recentSource.splice(at, 1);
                recentSource.unshift(cached);
            }
            return cached;
        }
    }
    const view = { text, code: maskCode(text) };
    if (cacheable) {
        recentSource.unshift(view);
        if (recentSource.length > 4)
            recentSource.pop();
    }
    return view;
}
function code(text) { return lex(text).code; }
function cleaned(text) {
    const view = lex(text);
    return view.clean ?? (view.clean = directives(view.code));
}
function directives(text) {
    return text.replace(/^[ \t]*#(?:[^\r\n]*\\\r?\n)*[^\r\n]*/gm, blank);
}
function closeOf(s, start) {
    const open = s.charCodeAt(start);
    if (open !== 40 && open !== 91 && open !== 123)
        return -1;
    const stack = [open === 40 ? 41 : open + 2];
    // Let V8 jump over long stretches of comments (masked to spaces), code and
    // whitespace. Allocate a fresh cursor so nested/reentrant calls never share state.
    const delimiter = /[(){}\[\]]/g;
    delimiter.lastIndex = start + 1;
    for (let m = delimiter.exec(s); m; m = delimiter.exec(s)) {
        const c = s.charCodeAt(m.index);
        if (c === 40 || c === 91 || c === 123)
            stack.push(c === 40 ? 41 : c + 2);
        else {
            if (stack.pop() !== c)
                return -1;
            if (!stack.length)
                return m.index;
        }
    }
    return -1;
}
function split(s, start, end, delim) {
    const pieces = [];
    let begin = start;
    for (let i = start; i < end; i++) {
        if ('({['.includes(s[i])) {
            i = closeOf(s, i);
            if (i < 0 || i >= end)
                return [];
        }
        else if (s[i] === delim) {
            pieces.push([begin, i]);
            begin = i + 1;
        }
    }
    if (s.slice(begin, end).trim())
        pieces.push([begin, end]);
    return pieces;
}
function findCBodies(text, name, includeStatic = true) {
    if (!isId.test(name) || !text.includes(name))
        return [];
    return bodiesInCode(cleaned(text), name, includeStatic);
}
function bodiesInCode(s, name, includeStatic = true) {
    if (/^(if|for|while|switch|return|sizeof)$/.test(name))
        return [];
    const hits = [];
    const re = new RegExp('\\b' + name + '\\s*\\(', 'g');
    for (let m = re.exec(s); m; m = re.exec(s)) {
        let i = m.index;
        while (i && !/[;{}]/.test(s[i - 1]))
            i--;
        const prefix = s.slice(i, m.index).trim();
        if (!/^[A-Za-z_][\w\s*]*$/.test(prefix) ||
            /\b(?:return|typedef|if|else|for|switch|while|case|do|sizeof)\b/.test(prefix) ||
            (!includeStatic && /\bstatic\b/i.test(prefix)))
            continue;
        const end = closeOf(s, re.lastIndex - 1);
        if (end >= 0 && !s.slice(re.lastIndex, end).includes(';') && /^\s*\{/.test(s.slice(end + 1)))
            hits.push(m.index);
    }
    return hits;
}
function memberAt(text, offset, name) {
    return findMember(text, name, offset);
}
function memberInType(text, type, name) {
    if (!isId.test(type) || !text.includes(type))
        return;
    return findMember(text, name, undefined, type);
}
// Walk each struct once, even if hundreds of unrelated tables have a field called Read.
function findMember(text, name, offset, wantedType) {
    if (!isId.test(name) || !text.includes(name))
        return;
    let found;
    for (const { type, fields } of layouts(text, wantedType, offset)) {
        for (const [index, field] of fields.entries()) {
            if (field.name !== name)
                continue;
            if (offset !== undefined && (offset < field.pos || offset >= field.pos + name.length))
                continue;
            if (found && found.index !== index)
                return;
            found = { type, index };
        }
    }
    return found;
}
function* layouts(text, wantedType, offset) {
    const s = code(text);
    const aliases = new Map();
    for (const alias of s.matchAll(/\btypedef\s+struct\s+([A-Za-z_]\w*)\s+([A-Za-z_]\w*)\s*;/g)) {
        // An EFI struct tag can have multiple ABI spellings (for example, a
        // compatibility typedef). A later alias must not hide a requested one.
        if (!wantedType || aliases.get(alias[1]) !== wantedType)
            aliases.set(alias[1], alias[2]);
    }
    const last = /\b([A-Za-z_]\w*)\s*$/;
    const inline = /\(\s*(?:EFIAPI\s*)?\*\s*([A-Za-z_]\w*)\s*\)\s*\(/;
    const starts = /\b(?:typedef\s+)?struct\s*(?:([A-Za-z_]\w*)\s*)?\{/g;
    for (let m = starts.exec(s); m; m = starts.exec(s)) {
        const start = starts.lastIndex - 1;
        if (offset !== undefined && start >= offset)
            break;
        const end = closeOf(s, start);
        if (end < 0 || (offset !== undefined && end < offset))
            continue;
        const typedef = /^\s*([A-Za-z_]\w*)\s*(?:[,;])/.exec(s.slice(end + 1));
        const type = m[0].startsWith('typedef') ? typedef?.[1] : aliases.get(m[1]);
        if (!type || (wantedType && type !== wantedType) || s.slice(start + 1, end).includes('#'))
            continue;
        const fields = [];
        for (const [a, b] of split(s, start + 1, end, ';')) {
            if (split(s, a, b, ',').length !== 1)
                break;
            const field = s.slice(a, b);
            const plain = last.exec(field);
            const pointer = inline.exec(field);
            const name = plain?.[1] ?? pointer?.[1] ?? '';
            const pos = a + (plain ? plain.index : pointer ? pointer.index + pointer[0].lastIndexOf(name) : 0);
            fields.push({ name, pos });
        }
        yield { type, fields };
    }
}
// Keep offsets and slot counts after a conditional. Never pick a branch without build flags.
function stableSlots(body) {
    const condition = /^[ \t]*#\s*(?:if|ifdef|ifndef)\b[^\r\n]*\r?\n([^#]*?)^[ \t]*#\s*else[ \t]*\r?\n([^#]*?)^[ \t]*#\s*endif\b[^\r\n]*/gm;
    const masked = body.replace(condition, (block, a, b, start) => {
        const entries = (s) => split(s, 0, s.length, ',').length;
        if (!/(?:^|,)\s*$/.test(body.slice(0, start)) || !/,\s*$/.test(a) || !/,\s*$/.test(b))
            return block;
        const count = entries(a);
        if (!count || count !== entries(b))
            return block;
        const filler = '0,'.repeat(count);
        return filler.padEnd(block.length);
    });
    return masked.includes('#') ? undefined : masked;
}
function callback(s, start) {
    const rhs = /^\s*(?:\(\s*[A-Z_][A-Z_0-9]*\s*\)\s*)*&?\s*([A-Za-z_]\w*)\s*$/.exec(s);
    if (rhs && !/^(NULL|TRUE|FALSE|nullptr)$/.test(rhs[1])) {
        return { name: rhs[1], offset: start + s.lastIndexOf(rhs[1]) };
    }
}
function tableSlots(original, s, start) {
    const end = closeOf(s, start);
    if (end < 0)
        return [];
    const body = original.slice(start + 1, end);
    const clean = s.slice(start + 1, end);
    const items = split(clean, 0, clean.length, ',');
    const designated = items.some(([a, b]) => /^\s*[.\[]/.test(clean.slice(a, b)));
    const values = designated ? clean : body.includes('#') ? stableSlots(body) : body;
    if (values === undefined)
        return [];
    const ranges = values === clean ? items : split(values, 0, values.length, ',');
    const slots = [];
    for (const [index, [a, b]] of ranges.entries()) {
        const expr = values.slice(a, b);
        const key = /^\s*\.\s*([A-Za-z_]\w*)\s*=/.exec(expr);
        if (designated && !key)
            continue;
        const from = a + (key?.[0].length ?? 0);
        if (designated && body.slice(from, a + expr.trimEnd().length).includes('#'))
            continue;
        const fn = callback(values.slice(from, b), start + 1 + from);
        if (fn)
            slots.push({ ...fn, member: key?.[1], index: designated ? undefined : index });
    }
    return slots;
}
function protocolTables(text, instance, external) {
    if (instance !== undefined && (!isId.test(instance) || !text.includes(instance)))
        return [];
    const view = lex(text), original = view.code;
    const s = view.clean ?? (view.clean = directives(original));
    const decl = new RegExp('\\b(' + identifier + ')\\s+(?:(?:const|CONST|volatile|VOLATILE)\\s+)*(' +
        (instance ?? identifier) + ')\\s*=\\s*\\{', 'g');
    const tables = [];
    const scopes = external ? functionScopes(s) : [];
    for (const m of s.matchAll(decl)) {
        if (external && !exportable(s, m.index, scopes))
            continue;
        const offset = m.index + m[0].lastIndexOf(m[2]);
        tables.push({ type: m[1], instance: m[2], offset, slots: tableSlots(original, s, m.index + m[0].length - 1) });
    }
    return tables;
}
function exportable(s, at, scopes) {
    const prefix = s.slice(0, at);
    const begin = Math.max(prefix.lastIndexOf(';'), prefix.lastIndexOf('}')) + 1;
    return !/\bstatic\b/i.test(prefix.slice(begin)) && !scopes.some(f => f.paramsStart <= at && at < f.end);
}
function findBindings(source, type, member, memberIndex, externalOnly = false) {
    if (!isId.test(type) || !isId.test(member) || !source.includes(type) || (memberIndex !== undefined && (!Number.isInteger(memberIndex) || memberIndex < 0)))
        return [];
    const view = lex(source), original = view.code;
    const s = view.clean ?? (view.clean = directives(original));
    const declarations = new RegExp('\\b' + type + '\\b\\s*(?:(?:const|CONST|volatile|VOLATILE)\\s+)*(\\*\\s*)?(' + identifier + ')\\s*(?=[=;])', 'g');
    const instances = new Map();
    const functions = externalOnly ? functionScopes(s) : [];
    const hits = [];
    for (let d = declarations.exec(s); d; d = declarations.exec(s)) {
        if (externalOnly && !exportable(s, d.index, functions))
            continue;
        instances.set(d[2], [...(instances.get(d[2]) ?? []), { offset: d.index, access: d[1] ? '->' : '.' }]);
        const init = /^=\s*\{/.exec(s.slice(declarations.lastIndex));
        if (d[1] || !init)
            continue;
        const start = declarations.lastIndex + init[0].length - 1;
        for (const slot of tableSlots(original, s, start)) {
            if (slot.member ? slot.member === member : slot.index === memberIndex) {
                hits.push({ name: slot.name, offset: slot.offset, instance: d[2] });
            }
        }
    }
    const assignment = new RegExp('\\b(' + identifier + ')\\s*(\\.|->)\\s*' + member + '\\s*=(?!=)([^;{}]+);', 'g');
    for (let a = assignment.exec(s); a; a = assignment.exec(s)) {
        const ds = instances.get(a[1]);
        if (ds?.length !== 1 || ds[0].offset > a.index || ds[0].access !== a[2] ||
            /(?:->|\.)\s*$/.test(s.slice(Math.max(0, a.index - 32), a.index)))
            continue;
        const end = assignment.lastIndex - 1;
        const start = end - a[3].length;
        const fn = callback(a[3], start);
        if (fn && !original.slice(start, end).includes('#'))
            hits.push({ ...fn, instance: a[1] });
    }
    return hits;
}
function findProtocolRegistrations(text, name) {
    if (!text.includes('ProtocolInterface'))
        return [];
    if (name !== undefined && !isId.test(name))
        return [];
    const s = cleaned(text);
    const re = /\b(?:(?:Core)?InstallMultipleProtocolInterfaces|(?:Core|Mm|Smm)?InstallProtocolInterface(?:Notify)?|(?:Core)?ReinstallProtocolInterface)\s*\(/g;
    const hits = [];
    for (let m = re.exec(s); m; m = re.exec(s)) {
        const open = re.lastIndex - 1, end = closeOf(s, open);
        if (end < 0)
            continue;
        const parts = split(s, open + 1, end, ',');
        const args = parts.map(([a, b]) => s.slice(a, b).trim());
        const api = m[0].trim();
        const add = (key, i) => {
            const guid = addressOf(args[key]);
            if (!guid || (name && guid !== name))
                return;
            const [a, b] = parts[i];
            if (!args[i])
                return;
            const guidOffset = s.lastIndexOf(guid, parts[key][1]);
            hits.push({ guid, guidOffset, offset: m.index, interfaceText: s.slice(a, b).trim(), marker: args[i] === 'NULL' });
        };
        if (api.includes('InstallMultipleProtocolInterfaces')) {
            for (let i = 1; i + 1 < args.length && args[i] !== 'NULL'; i += 2)
                add(i, i + 1);
        }
        else {
            const expect = api.includes('InterfaceNotify') ? 5 : 4;
            if (args.length === expect)
                add(1, 3);
        }
    }
    return hits;
}
function findMarkerInstalls(text, name) {
    return findProtocolRegistrations(text, name).filter(x => x.marker).map(x => x.offset);
}
function receiverType(text, variable) {
    if (!isId.test(variable))
        return;
    const matches = pointerTypes(cleaned(text), variable);
    return matches.size === 1 ? [...matches][0] : undefined;
}
function memberAccess(text, offset) {
    const prefix = code(text.slice(0, offset)).trimEnd();
    if (!prefix.endsWith('->'))
        return { indirect: prefix.endsWith('.') };
    const left = prefix.slice(0, -2).trimEnd();
    // Only a direct nullary call may be treated as a getter. Do not mistake
    // Wrapped(Get()), Other->Get(), casts, or a function pointer for Get().
    if (left.endsWith(')')) {
        const call = /\b([A-Za-z_]\w*)\s*\(\s*\)((?:\s*\))*)$/.exec(left);
        if (!call)
            return { indirect: true };
        let before = left.slice(0, call.index).trimEnd();
        if (/(?:->|\.|::)$/.test(before))
            return { indirect: true };
        for (const c of call[2]) {
            if (c !== ')')
                continue;
            if (!before.endsWith('('))
                return { indirect: true };
            before = before.slice(0, -1).trimEnd();
            if (/(?:\w|\]|\))$/.test(before) && !/\breturn$/.test(before))
                return { indirect: true };
        }
        return { indirect: true, getter: call[1] };
    }
    const id = /\b[A-Za-z_]\w*$/.exec(left);
    const field = /\b([A-Za-z_]\w*)\s*->\s*([A-Za-z_]\w*)$/.exec(left);
    if (field && !/(?:->|\.|::)\s*$/.test(left.slice(0, field.index))) {
        return { indirect: true, field: { owner: field[1], name: field[2] } };
    }
    if (!id || /(?:->|\.|::)\s*$/.test(left.slice(0, id.index)))
        return { indirect: true };
    return { indirect: true, receiver: id[0], offset: id.index };
}
function pointerTypes(s, variable) {
    const decl = new RegExp('\\b(' + identifier + ')\\b\\s*(?:(?:const|CONST|volatile|VOLATILE)\\s+)*\\*\\s*(?:(?:const|CONST|volatile|VOLATILE)\\s+)*' + variable + '\\s*(?=[=;,)])', 'g');
    const matches = new Set();
    for (let m = decl.exec(s); m; m = decl.exec(s)) {
        if (!/^(?:return|const|CONST|volatile|VOLATILE|VOID|void)$/.test(m[1]))
            matches.add(m[1]);
    }
    // A handle typedef can include the pointer. Its actual protocol must still
    // be established from a matching typedef, never inferred by renaming it.
    const handle = new RegExp('\\b(' + identifier + '_HANDLE)\\s+' + variable + '\\s*(?=[=;,)])', 'g');
    for (const m of s.matchAll(handle))
        matches.add(m[1]);
    return matches;
}
// An extern declaration may live in a library header included indirectly.
// Do not interpret locals, parameters or generic VOID pointers as an interface.
function externInterfaceType(text, variable) {
    if (!isId.test(variable) || !text.includes(variable))
        return;
    const s = cleaned(text);
    const decl = new RegExp('\\b(?:extern|EXTERN)\\s+(?:(?:const|CONST)\\s+)?(' + identifier +
        ')\\s*\\*\\s*(?:(?:const|CONST)\\s+)?' + variable + '\\s*;', 'g');
    const declarations = [...s.matchAll(decl)];
    if (!declarations.length)
        return;
    const scopes = functionScopes(s);
    const types = new Set(declarations.filter(m => !scopes.some(f => f.start <= m.index && m.index < f.end)).map(m => m[1]));
    const type = types.size === 1 ? [...types][0] : undefined;
    return type && /(?:^|_)(?:PROTOCOL|PPI)(?:_|$)/i.test(type) ? type : undefined;
}
// Resolve Private->DiskIo->WriteDisk through the Private type's own struct.
// A same-named field on another struct or a free variable is unrelated.
function interfaceFieldType(text, ownerType, field) {
    if (!isId.test(ownerType) || !isId.test(field) || !text.includes(field) || !text.includes(ownerType))
        return;
    const s = code(text);
    const types = new Set();
    for (const layout of layouts(text, ownerType)) {
        for (const entry of layout.fields) {
            if (entry.name !== field)
                continue;
            const decl = /\b([A-Za-z_]\w*)\s*\*\s*(?:(?:const|CONST)\s+)?$/.exec(s.slice(0, entry.pos));
            if (!decl || !/(?:^|_)(?:PROTOCOL|PPI)(?:_|$)/i.test(decl[1]))
                return;
            types.add(decl[1]);
        }
    }
    return types.size === 1 ? [...types][0] : undefined;
}
function calls(s, re) {
    const hits = [];
    for (let m = re.exec(s); m; m = re.exec(s)) {
        const open = re.lastIndex - 1;
        const end = closeOf(s, open);
        if (end < 0)
            continue;
        hits.push({ offset: m.index, api: m[1], args: split(s, open + 1, end, ',').map(([a, b]) => s.slice(a, b).trim()) });
    }
    return hits;
}
function addressOf(expr) {
    // Strip pointer casts and balanced wrappers, without accepting arithmetic
    // or a cast's first argument as the installed address.
    let value = expr.trim();
    for (let depth = 0; depth < 8 && value.startsWith('('); depth++) {
        const cast = /^\(\s*(?:(?:CONST|const)\s+)?[A-Za-z_]\w*(?:\s*\*)+\s*\)\s*/.exec(value);
        if (cast)
            value = value.slice(cast[0].length);
        else if (closeOf(value, 0) === value.length - 1)
            value = value.slice(1, -1).trim();
        else
            return;
    }
    return /^&\s*([A-Za-z_]\w*)$/.exec(value)?.[1] ?? /^&\s*\(\s*([A-Za-z_]\w*)\s*\)$/.exec(value)?.[1];
}
function findPpiLookups(text, receiver) {
    return lookupGuids(cleaned(text), receiver, 'ppi');
}
function lookupGuids(s, receiver, kind, scope, conditional = true) {
    if (!isId.test(receiver))
        return [];
    const result = new Set();
    const direct = (argsSource, target) => {
        if (kind !== 'ppi') {
            const protocolGuids = new Set();
            let previous = -1;
            for (const { api, args, offset } of calls(argsSource, /->\s*((?:Smm|Mm)?LocateProtocol|HandleProtocol|OpenProtocol)\s*\(/g)) {
                if (args.length !== (api === 'OpenProtocol' ? 6 : 3) || addressOf(args[2]) !== target)
                    continue;
                const guid = addressOf(args[api.endsWith('LocateProtocol') ? 0 : 1]);
                // A straight-line lookup replaces the earlier value. Keep alternatives across branches.
                if (!conditional && previous >= 0 &&
                    !/[{}?:]|&&|\|\||\b(?:if|else|switch|for|while|goto)\b/.test(argsSource.slice(previous, offset))) {
                    protocolGuids.clear();
                }
                previous = offset;
                if (guid)
                    protocolGuids.add(guid);
            }
            for (const guid of protocolGuids)
                result.add(guid);
            if (kind === 'protocol')
                return;
        }
        for (const { api, args } of calls(argsSource, /(\bPeiServicesLocatePpi|->\s*LocatePpi)\s*\(/g)) {
            const skip = api.startsWith('->') ? 1 : 0;
            if (args.length !== skip + 4 || addressOf(args[skip + 3]) !== target)
                continue;
            const guid = addressOf(args[skip]);
            if (guid)
                result.add(guid);
        }
    };
    const local = scope ? s.slice(scope.start, scope.end) : s;
    direct(local, receiver);
    // Common PEI pattern: a same-file getter returns the local LocatePpi output.
    const getters = new RegExp('\\b' + receiver + '\\s*=\\s*(' + identifier + ')\\s*\\(\\s*\\)\\s*;', 'g');
    for (const assignment of local.matchAll(getters)) {
        const bodies = bodiesInCode(s, assignment[1]);
        if (bodies.length !== 1)
            continue;
        const open = s.indexOf('(', bodies[0]);
        const paramsEnd = closeOf(s, open);
        if (paramsEnd < 0 || !/^(?:VOID|void)?$/.test(s.slice(open + 1, paramsEnd).trim()))
            continue;
        const bodyStart = s.indexOf('{', paramsEnd);
        const bodyEnd = closeOf(s, bodyStart);
        if (bodyEnd < 0)
            continue;
        const body = s.slice(bodyStart + 1, bodyEnd);
        const returns = [...body.matchAll(/\breturn\b([^;]*);/g)];
        const output = returns.length === 1 ? returns[0][1].trim() : '';
        if (isId.test(output))
            direct(body, output);
    }
    return [...result];
}
// Interpret GUID and output positions together; different UEFI lookup APIs differ.
function* interfaceLookups(s) {
    for (const { api, args, offset } of calls(s, /(\bPeiServicesLocatePpi|->\s*(?:LocatePpi|(?:Smm|Mm)?LocateProtocol|HandleProtocol|OpenProtocol))\s*\(/g)) {
        const ppi = api.endsWith('LocatePpi');
        const count = ppi ? (api.startsWith('->') ? 5 : 4) : api.endsWith('OpenProtocol') ? 6 : 3;
        if (args.length !== count)
            continue;
        const guid = addressOf(args[ppi ? count - 4 : api.endsWith('LocateProtocol') ? 0 : 1]);
        if (guid)
            yield { guid, offset, api: api.replace(/^->\s*/, ''), ppi,
                output: addressOf(args[ppi ? count - 1 : 2]) };
    }
}
function findGuidLookups(text) {
    if (!/LocatePpi|(?:Locate|Open|Handle)Protocol/.test(text))
        return [];
    return Array.from(interfaceLookups(cleaned(text)), ({ guid, offset, api, ppi }) => ({ guid, offset, api, ppi }));
}
function findInstalledPpis(text, guid) {
    if (!text.includes('EFI_PEI_PPI_DESCRIPTOR'))
        return [];
    if (guid !== undefined && !isId.test(guid))
        return [];
    const view = lex(text), original = view.code;
    const s = view.clean ?? (view.clean = directives(original));
    const installs = calls(s, /(\bPeiServices(?:Re)?[Ii]nstallPpi|->\s*(?:Re)?[Ii]nstallPpi)\s*\(/g);
    const starts = new Map();
    for (const { api, args } of installs) {
        const reinstall = /reinstall/i.test(api);
        const count = (api.startsWith('->') ? 1 : 0) + (reinstall ? 2 : 1);
        if (args.length !== count)
            continue;
        const arg = args[count - 1];
        const list = /^&?\s*([A-Za-z_]\w*)\s*(?:\[\s*(\d+)\s*\])?$/.exec(arg);
        if (!list || (list[2] !== undefined && !arg.startsWith('&')))
            continue;
        starts.set(list[1], [...(starts.get(list[1]) ?? []), { index: Number(list[2] ?? '0'), reinstall }]);
    }
    const hits = [];
    const decl = /\bEFI_PEI_PPI_DESCRIPTOR\s+(?:(?:CONST|const)\s+)?([A-Za-z_]\w*)\s*(\[[^\]\r\n]*\])?\s*=\s*\{/g;
    for (let d = decl.exec(s); d; d = decl.exec(s)) {
        const indices = starts.get(d[1]);
        if (!indices)
            continue;
        const start = decl.lastIndex - 1;
        const end = closeOf(s, start);
        if (end < 0 || original.slice(start, end).includes('#'))
            continue;
        const rows = d[2] ? split(s, start + 1, end, ',') : [[start, end + 1]];
        for (const { index, reinstall } of indices) {
            for (let i = index; i < rows.length; i++) {
                const [a, b] = rows[i];
                const begin = s.indexOf('{', a);
                const finish = begin >= a && begin < b && !s.slice(a, begin).trim() ? closeOf(s, begin) : -1;
                if (finish < 0 || finish >= b || s.slice(finish + 1, b).trim())
                    break;
                const parts = split(s, begin + 1, finish, ',');
                const fields = parts.map(([x, y]) => s.slice(x, y).trim());
                const named = fields.some(f => f.startsWith('.'));
                const field = (name, ix) => named ?
                    fields.map(f => new RegExp('^\\.\\s*' + name + '\\s*=\\s*(.*)$', 's').exec(f)?.[1]).find(Boolean) : fields[ix];
                const flags = field('Flags', 0) ?? '';
                const key = field('Guid', 1) ?? '';
                const ppi = field('Ppi', 2) ?? '';
                const symbol = addressOf(key);
                if (symbol && (!guid || symbol === guid) && /\bEFI_PEI_PPI_DESCRIPTOR_PPI\b/.test(flags) &&
                    !/\bEFI_PEI_PPI_DESCRIPTOR_NOTIFY_\w+\b/.test(flags)) {
                    const instance = addressOf(ppi);
                    const guidField = named ? fields.findIndex(f => /^\.\s*Guid\s*=/.test(f)) : 1;
                    const offset = s.lastIndexOf(symbol, parts[guidField][1]);
                    if ((instance || /^(NULL|nullptr)$/.test(ppi)) && !hits.some(h => h.offset === offset)) {
                        hits.push({ guid: symbol, instance, offset });
                    }
                }
                if (/\bEFI_PEI_PPI_DESCRIPTOR_TERMINATE_LIST\b/.test(flags) || reinstall || !d[2])
                    break;
            }
        }
    }
    return hits;
}
function functionScopes(s) {
    const hits = [];
    const names = /\b([A-Za-z_]\w*)\s*\(/g;
    for (let m = names.exec(s); m; m = names.exec(s)) {
        let left = m.index;
        while (left && !/[;{}]/.test(s[left - 1]))
            left--;
        const prefix = s.slice(left, m.index).trim();
        if (!/^[A-Za-z_][\w\s*]*$/.test(prefix) ||
            /\b(?:return|typedef|if|else|for|switch|while|case|do|sizeof)\b/.test(prefix))
            continue;
        const open = names.lastIndex - 1;
        const end = closeOf(s, open);
        if (end < open || s.slice(open + 1, end).includes(';'))
            continue;
        const brace = /^\s*\{/.exec(s.slice(end + 1));
        if (!brace)
            continue;
        const start = end + 1 + brace[0].length;
        const bodyEnd = closeOf(s, start - 1);
        if (bodyEnd < start)
            continue;
        const params = split(s, open + 1, end, ',').map(([a, b]) => /\b([A-Za-z_]\w*)\s*$/.exec(s.slice(a, b))?.[1] ?? '');
        hits.push({ name: m[1], offset: m.index, internal: /\bstatic\b/i.test(prefix), params, paramsStart: open + 1, start, end: bodyEnd });
        names.lastIndex = bodyEnd + 1;
    }
    return hits;
}
// Index a large protocol once instead of reparsing its source for every service.
function functionBodies(text, names, external) {
    return functionScopes(cleaned(text)).filter(f => names.has(f.name) && !(external && f.internal));
}
// Infer the static return type independently of the runtime instance. Only attach a
// GUID when the getter directly returns the exact local populated by one lookup.
function getterContext(text, getter) {
    if (!isId.test(getter))
        return;
    const view = lex(text), original = view.code;
    if (new RegExp('^[ \\t]*#\\s*define\\s+' + getter + '\\b', 'm').test(original))
        return;
    const s = view.clean ?? (view.clean = directives(original));
    const bodies = bodiesInCode(s, getter);
    if (bodies.length !== 1)
        return;
    const at = bodies[0], open = s.indexOf('(', at), paramsEnd = closeOf(s, open);
    if (paramsEnd < 0 || !/^(?:VOID|void)?$/.test(s.slice(open + 1, paramsEnd).trim()))
        return;
    let start = at;
    while (start && !/[;{}]/.test(s[start - 1]))
        start--;
    const decl = /\b([A-Za-z_]\w*)\s*(?:(?:const|volatile)\s+)*\*\s*(?:(?:const|volatile|EFIAPI)\s*)*$/i.exec(s.slice(start, at));
    if (!decl || /^(?:void|const|volatile|EFIAPI)$/i.test(decl[1]))
        return;
    const type = decl[1], inferred = { type, guids: [] };
    const brace = s.indexOf('{', paramsEnd), end = closeOf(s, brace);
    if (end < 0 || original.slice(brace, end).includes('#'))
        return inferred;
    const body = s.slice(brace + 1, end);
    const returns = [...body.matchAll(/\breturn\b([^;]*);/g)];
    if (returns.length !== 1)
        return inferred;
    const output = returns[0][1].trim(), before = body.slice(0, returns[0].index);
    if (!isId.test(output) || /[{}?:]|&&|\|\||\b(?:if|else|switch|for|while|goto|do)\b/.test(before))
        return inferred;
    const declared = pointerTypes(before, output);
    if (declared.size !== 1 || !declared.has(type) ||
        [...before.matchAll(new RegExp('&\\s*' + output + '\\b', 'g'))].length !== 1)
        return inferred;
    const hits = [...interfaceLookups(before)].filter(hit => hit.output === output);
    if (hits.length !== 1 || hits[0].ppi !== isPpiType(type))
        return inferred;
    const lookupEnd = closeOf(before, before.indexOf('(', hits[0].offset));
    if (lookupEnd < 0 || new RegExp('\\b' + output + '\\b').test(before.slice(lookupEnd + 1)))
        return inferred;
    return { type, guids: [hits[0].guid], forwardedFrom: getter + '() returns ' + output };
}
// Follow a direct call in another translation unit of the same consuming module.
function forwardedLookups(text, param, type) {
    const s = cleaned(text);
    const hits = [];
    const scopes = functionScopes(s);
    if (scopes.some(f => f.name === param.name))
        return hits;
    for (const f of scopes) {
        const pattern = new RegExp('\\b(' + param.name + ')\\s*\\(', 'g');
        for (const call of calls(s.slice(f.start, f.end), pattern)) {
            const at = f.start + call.offset;
            const actual = call.args[param.slot];
            if (call.args.length !== param.count || !isId.test(actual) ||
                /(?:\.|->|::)\s*$/.test(s.slice(f.start, at)))
                continue;
            const origin = receiverContext(text, actual, at, type);
            if (origin.type && origin.type !== type)
                continue;
            for (const guid of origin.guids) {
                hits.push({ guid, route: param.name + ' arg ' + (param.slot + 1) + ' ← ' + actual });
            }
        }
    }
    return hits;
}
function receiverContext(text, receiver, use, typeHint) {
    if (!isId.test(receiver))
        return { guids: [] };
    const s = cleaned(text);
    const scopes = functionScopes(s);
    const origin = scopes.find(f => f.start <= use && use < f.end);
    const types = origin ? pointerTypes(s.slice(origin.paramsStart, use), receiver) : new Set();
    const local = types.size > 0 || origin?.params.includes(receiver);
    // Only declarations outside function bodies and parameter lists can name a shared receiver.
    if (!local) {
        let start = 0;
        for (const scope of scopes) {
            if (scope.paramsStart >= use)
                break;
            for (const t of pointerTypes(s.slice(start, scope.paramsStart), receiver))
                types.add(t);
            start = scope.end + 1;
        }
        for (const t of pointerTypes(s.slice(start, use), receiver))
            types.add(t);
    }
    const type = types.size === 1 ? [...types][0] : undefined;
    const firstSlot = origin?.params.indexOf(receiver) ?? -1;
    const parameter = origin && firstSlot >= 0 && !origin.internal
        ? { name: origin.name, slot: firstSlot, count: origin.params.length } : undefined;
    if (!/LocatePpi|(?:Locate|Open|Handle)Protocol/.test(s))
        return { type, guids: [], parameter };
    const hint = type ?? typeHint;
    const kind = !hint ? 'unknown' : isPpiType(hint) ? 'ppi' : 'protocol';
    const lookup = (variable, start, end) => lookupGuids(s, variable, kind, { start, end }, /^[ \t]*#\s*(?:if|else|elif)/m.test(text.slice(start, end)));
    if (!origin)
        return { type, guids: lookupGuids(s.slice(0, use), receiver, kind) };
    if (firstSlot < 0) {
        const guids = lookup(receiver, origin.start, use);
        if (local || guids.length)
            return { type, guids };
        // A global can be initialized in a separate routine. Skip any shadowing locals.
        for (const f of scopes) {
            if (f === origin || f.params.includes(receiver) || pointerTypes(s.slice(f.paramsStart, f.end), receiver).size)
                continue;
            guids.push(...lookup(receiver, f.start, f.end));
        }
        return { type, guids: [...new Set(guids)] };
    }
    const guids = new Set();
    const routes = new Set();
    const walked = new Set();
    let budget = 50;
    const trace = (f, variable, before, depth, path) => {
        const id = f.start + ':' + variable + ':' + before;
        if (depth > 5 || budget-- <= 0 || walked.has(id))
            return;
        walked.add(id);
        const local = lookup(variable, f.start, before);
        for (const guid of local) {
            guids.add(guid);
            if (path.length)
                routes.add(path.join(' → '));
        }
        const index = f.params.indexOf(variable);
        if (local.length || index < 0 || scopes.filter(scope => scope.name === f.name).length !== 1)
            return;
        for (const caller of scopes) {
            const pattern = new RegExp('\\b(' + f.name + ')\\s*\\(', 'g');
            for (const call of calls(s.slice(caller.start, caller.end), pattern)) {
                const at = caller.start + call.offset;
                if (call.args.length !== f.params.length ||
                    /(?:\.|->|::)\s*$/.test(s.slice(caller.start, at)))
                    continue;
                const actual = call.args[index];
                if (actual && isId.test(actual)) {
                    trace(caller, actual, at, depth + 1, [...path, f.name + ' arg ' + (index + 1) + ' ← ' + actual]);
                }
            }
        }
    };
    trace(origin, receiver, use, 0, []);
    return { type, guids: [...guids], parameter, forwardedFrom: routes.size === 1 ? [...routes][0] : undefined };
}
function isPpiType(type) {
    return /(?:^|_)PPI(?:_|$)/i.test(type ?? '');
}
function interfaceAlias(text, name) {
    if (!isId.test(name) || !text.includes('typedef'))
        return;
    const aliases = new Set();
    const s = cleaned(text);
    for (const m of s.matchAll(/\btypedef\s+([A-Za-z_]\w*)\s+(?:\*\s*)?([A-Za-z_]\w*)\s*;/g)) {
        if (m[2] === name && m[1] !== name && /(?:PPI|PROTOCOL|INTERFACE)/i.test(m[1]))
            aliases.add(m[1]);
    }
    // Match the shared struct tag in paired forward typedefs, e.g.
    // typedef struct _FILE EFI_FILE_PROTOCOL; typedef struct _FILE *EFI_FILE_HANDLE;
    const tags = new Set();
    for (const m of s.matchAll(/\btypedef\s+struct\s+([A-Za-z_]\w*)\s*\*\s*([A-Za-z_]\w*)\s*;/g)) {
        if (m[2] === name)
            tags.add(m[1]);
    }
    if (tags.size > 1)
        return;
    if (tags.size) {
        for (const m of s.matchAll(/\btypedef\s+struct\s+([A-Za-z_]\w*)\s+([A-Za-z_]\w*)\s*;/g)) {
            if (tags.has(m[1]) && /(?:PPI|PROTOCOL|INTERFACE)/i.test(m[2]))
                aliases.add(m[2]);
        }
    }
    return aliases.size === 1 ? [...aliases][0] : undefined;
}
// PI exposes a const EFI_PEI_SERVICES ** either as a formal parameter or
// through PeiServicesTablePointerLib's cache. A spelling alone proves neither.
function peiServiceDereference(text, at) {
    const s = cleaned(text);
    const left = s.slice(0, at);
    const m = /\(\s*(\*\s*\*?)\s*([A-Za-z_]\w*)\s*\)\s*(->|\.)\s*$/.exec(left);
    if (!m || (m[1].replace(/\s/g, '') === '**') !== (m[3] === '.'))
        return false;
    const scopes = functionScopes(s);
    const fn = scopes.find(f => f.start <= m.index && at < f.end);
    if (!fn)
        return false;
    const receiver = m[2];
    const qualified = '(?:\\s*(?:CONST|const|VOLATILE|volatile)\\b)*\\s*';
    const typed = '\\bEFI_PEI_SERVICES\\b' + qualified + '\\*' + qualified + '\\*' + qualified + receiver + '\\b';
    const before = s.slice(fn.start, m.index);
    if (fn.params.includes(receiver)) {
        const parameter = new RegExp(typed + '\\s*(?=[,)])');
        if (!parameter.test(s.slice(fn.paramsStart, fn.start)))
            return false;
        // Do not borrow a hidden outer declaration across a local redeclaration.
        const local = new RegExp('\\b([A-Za-z_]\\w*)\\s*(?:\\*\\s*)+\\b' + receiver + '\\b\\s*(?=[=;,\\[])');
        return !local.test(before);
    }
    const getter = 'GetPeiServicesTablePointer';
    // Keep the local proof straight-line. Refuse labels, conditional branches
    // (including preprocessor branches) and prior exits rather than guessing.
    const original = code(text);
    if (original.slice(fn.paramsStart, m.index).includes('#') ||
        /[{}?:]|&&|\|\||\b(?:if|else|switch|for|while|do|goto|case|default|break|continue)\b/.test(before))
        return false;
    const directive = /^[ \t]*#[ \t]*include[ \t]*(?:<Library\/PeiServicesTablePointerLib\.h>|"Library\/PeiServicesTablePointerLib\.h")/gm;
    if (![...text.slice(0, fn.offset).matchAll(directive)].some(hit => original[hit.index + hit[0].indexOf('#')] === '#'))
        return false;
    if (scopes.some(f => f.name === getter) || fn.params.includes(getter) ||
        new RegExp('^[ \\t]*#[ \\t]*(?:define|undef)[ \\t]+(?:' + getter + '|' + receiver + ')\\b', 'm').test(original.slice(0, m.index)))
        return false;
    // Require exactly the local declaration with an immediate getter assignment
    // or a direct initializer. This deliberately does not follow aliases or
    // declarations and assignments separated by unknown C statements.
    const init = '=\\s*' + getter + '\\s*\\(\\s*\\)\\s*;';
    const provenance = new RegExp('(?:^|;)\\s*(?:(?:const|CONST|volatile|VOLATILE|register|auto)\\s+)*' + typed +
        '\\s*(?:' + init + '|;\\s*' + receiver + '\\s*' + init + ')').exec(before);
    if (!provenance)
        return false;
    const start = before.slice(0, provenance.index);
    const rest = before.slice(provenance.index + provenance[0].length);
    if (/\breturn\b/.test(start) || /\breturn\b[^;]*;/.test(rest))
        return false;
    // Reject extra uses before the call. They can reassign the pointer, write
    // through it, or pass its address somewhere this lightweight parser can't see.
    const mentioned = new RegExp('\\b(?:' + receiver + '|' + getter + '|SetPeiServicesTablePointer|MigratePeiServicesTablePointer)\\b');
    if (mentioned.test(start) || mentioned.test(rest))
        return false;
    // There must be a dereference or dot expression, not an argument list whose
    // result happens to use -> (e.g. Proxy(*Services)->LocatePpi).
    return !/[\w)\]]\s*$/.test(rest) || /\breturn\s*$/.test(rest);
}
// Require a genuine declaration in a Library/<Class>.h, not a token found
// merely in a comment, macro invocation, function body or function pointer.
function hasCPrototype(text, name) {
    if (!isId.test(name) || !text.includes(name))
        return false;
    const s = cleaned(text);
    const matches = new RegExp('\\b' + name + '\\s*\\(', 'g');
    for (const m of s.matchAll(matches)) {
        const at = m.index;
        let start = at;
        while (start && !/[;{}]/.test(s[start - 1]))
            start--;
        const prefix = s.slice(start, at).trim();
        if (!/^[A-Za-z_][\w\s*]*$/.test(prefix) ||
            /\b(?:return|typedef|if|else|for|switch|while|case|do|sizeof)\b/.test(prefix))
            continue;
        const close = closeOf(s, at + m[0].length - 1);
        if (close >= 0 && !s.slice(at + m[0].length, close).includes(';') &&
            /^\s*;/.test(s.slice(close + 1)))
            return true;
    }
    return false;
}
// A proof can cross a nested branch only downwards, never out of a completed
// branch or across a sibling branch. Compare lexical blocks, not indentation.
function handleBlockPath(body, at) {
    const path = [];
    for (const m of body.slice(0, at).matchAll(/[{}]/g)) {
        if (m[0] === '{')
            path.push(m.index);
        else
            path.pop();
    }
    return path;
}
function sameBlocks(a, b) {
    return a.length === b.length && a.every((value, i) => value === b[i]);
}
function handleStatement(body, at) {
    const prefix = body.slice(0, at);
    const start = Math.max(prefix.lastIndexOf(';'), prefix.lastIndexOf('{'), prefix.lastIndexOf('}')) + 1;
    return /^\s*(?:[A-Za-z_]\w*\s*=\s*)?$/.test(prefix.slice(start));
}
function noHandlePointerWrite(body, name) {
    // &name can escape, even if the called code is not visible in this file.
    const changes = new RegExp('(?:&\\s*|\\+\\+\\s*|--\\s*)\\b' + name +
        '\\b|\\b' + name + '\\s*(?:(?:<<|>>|[+\\-*/%&|^])?=(?!=)|\\+\\+|--)');
    const shadow = new RegExp('\\b[A-Za-z_]\\w*\\s*\\*\\s*' + name + '\\s*(?=[=;,)])');
    return !changes.test(body) && !shadow.test(body);
}
// Recognize ownership evidence only when a companion interface on the exact
// same handle is used to recover a typed private object. Two GUID lookups on
// the same handle without container recovery do not establish an owner.
function sameHandleOwnership(text, receiver, useOffset) {
    if (!isId.test(receiver) || !/OpenProtocol|HandleProtocol/.test(text))
        return;
    const s = cleaned(text);
    const scope = functionScopes(s).find(f => f.start <= useOffset && useOffset < f.end);
    if (!scope || !/^[^#]*$/.test(code(text).slice(scope.paramsStart, useOffset)))
        return;
    const body = s.slice(scope.start, useOffset);
    const beforeBody = s.slice(scope.paramsStart, scope.start);
    const owns = new RegExp('\\b' + receiver + '\\s*->\\s*$').test(body);
    if (!owns || pointerTypes(beforeBody + body, receiver).size !== 1)
        return;
    const lookups = calls(body, /\bgBS\s*->\s*(OpenProtocol|HandleProtocol)\s*\(/g).flatMap(call => {
        const open = body.indexOf('(', call.offset), close = closeOf(body, open);
        const handle = call.args[0]?.replace(/\s+/g, '');
        const guid = addressOf(call.args[1] ?? '');
        const output = addressOf(call.args[2] ?? '');
        if (!handle || !/^[A-Za-z_]\w*(?:\[(?:[A-Za-z_]\w*|\d+)\])?$/.test(handle) ||
            /^(?:NULL|TRUE|FALSE)$/.test(handle) || !guid || !output ||
            call.args.length !== (call.api === 'OpenProtocol' ? 6 : 3) || close < 0 ||
            !/^\s*;/.test(body.slice(close + 1)) || !handleStatement(body, call.offset))
            return [];
        return [{ start: call.offset, end: close + 1, handle, guid, output, path: handleBlockPath(body, call.offset) }];
    });
    const targets = lookups.filter(l => l.output === receiver);
    if (targets.length !== 1)
        return;
    const target = targets[0], usePath = handleBlockPath(body, body.length);
    if (!sameBlocks(target.path, usePath.slice(0, target.path.length)))
        return;
    const base = /^([A-Za-z_]\w*)/.exec(target.handle)[1];
    const declaration = new RegExp('\\bEFI_HANDLE\\b\\s*(?:\\*\\s*)?' + base + '\\b\\s*(?=\\[|[=;,)]|$)');
    if (!declaration.test(beforeBody + body.slice(0, target.start)))
        return;
    const evidence = [];
    for (const anchor of lookups) {
        if (anchor.output === receiver || anchor.guid === target.guid || anchor.handle !== target.handle ||
            !sameBlocks(anchor.path, target.path) || lookups.filter(l => l.output === anchor.output).length !== 1 ||
            !pointerTypes(beforeBody + body.slice(0, anchor.start), anchor.output).size)
            continue;
        const recovery = new RegExp('\\b([A-Za-z_]\\w*)\\s*=\\s*([A-Za-z_]\\w*)\\s*\\(\\s*' + anchor.output +
            '\\s*(?:,\\s*([A-Za-z_]\\w*)\\s*,\\s*([A-Za-z_]\\w*)\\s*,\\s*[A-Za-z_]\\w*)?\\s*\\)\\s*;', 'g');
        const found = [...body.matchAll(recovery)].filter(m => {
            const at = m.index;
            if (at < anchor.end || !handleStatement(body, at) || !sameBlocks(target.path, handleBlockPath(body, at)))
                return false;
            if ((m[2] === 'CR') !== !!m[3])
                return false;
            const owner = pointerTypes(beforeBody + body.slice(0, at), m[1]);
            return owner.size === 1 && (!m[3] || owner.has(m[3]));
        });
        if (found.length !== 1)
            continue;
        // Lookups consume the handle and assign their respective output. Mask
        // only those calls; any other mention of the handle/index, or another
        // write/escape of a recovered pointer, leaves this evidence unproven.
        const pair = [target, anchor].sort((a, b) => a.start - b.start);
        const tail = body.slice(pair[0].end, pair[1].start) + ';' + body.slice(pair[1].end);
        const handleWords = target.handle.match(/[A-Za-z_]\w*/g);
        if (new RegExp('\\b(?:' + handleWords.join('|') + ')\\b').test(tail) ||
            /\bgoto\b|(?:^|\n)\s*(?:[A-Za-z_]\w*|case\s+[^:\r\n]+)\s*:/m.test(tail) ||
            !noHandlePointerWrite(tail, receiver) || !noHandlePointerWrite(tail, anchor.output))
            continue;
        const m = found[0];
        const afterRecovery = body.slice(m.index + m[0].length);
        if (!noHandlePointerWrite(afterRecovery, m[1]) || !new RegExp('\\b' + m[1] + '\\s*->\\s*\\w+').test(afterRecovery))
            continue;
        const ownerType = [...pointerTypes(beforeBody + body.slice(0, m.index), m[1])][0];
        evidence.push({ targetGuid: target.guid, anchorGuid: anchor.guid, handle: target.handle,
            ownerType, recoveryMacro: m[2], anchorField: m[4] });
    }
    return evidence.length === 1 ? evidence[0] : undefined;
}
// Keep the header match separate from lookup parsing: a private container
// macro often lives in the driver header, not the consumer translation unit.
function handleRecoveryField(text, evidence) {
    if (evidence.anchorField)
        return evidence.anchorField;
    if (!isId.test(evidence.recoveryMacro) || !isId.test(evidence.ownerType) ||
        !text.includes(evidence.recoveryMacro))
        return;
    const s = code(text).replace(/\\\r?\n/g, ' ');
    const defs = new RegExp('^[ \\t]*#[ \\t]*define[ \\t]+' + evidence.recoveryMacro + '\\b[^\\r\\n]*', 'gm');
    const matches = [...s.matchAll(defs)];
    if (matches.length !== 1 || new RegExp('^[ \\t]*#[ \\t]*undef[ \\t]+' + evidence.recoveryMacro + '\\b', 'm').test(s))
        return;
    const def = new RegExp('^[ \\t]*#[ \\t]*define[ \\t]+' + evidence.recoveryMacro +
        '\\(\\s*([A-Za-z_]\\w*)\\s*\\)\\s*(.*)$').exec(matches[0][0]);
    if (!def)
        return;
    let expr = def[2].trim();
    while (expr.startsWith('(') && closeOf(expr, 0) === expr.length - 1)
        expr = expr.slice(1, -1).trim();
    const cr = /^CR\s*\((.*)\)$/.exec(expr);
    if (!cr)
        return;
    const pieces = cr[1].split(',').map(x => x.trim());
    const anchor = pieces[0]?.replace(/^\(\s*([A-Za-z_]\w*)\s*\)$/, '$1');
    if (pieces.length !== 4 || anchor !== def[1] || pieces[1] !== evidence.ownerType ||
        !isId.test(pieces[2]) || !isId.test(pieces[3]))
        return;
    return pieces[2];
}
function handleEmbeddedAddress(expr) {
    const raw = expr.trim();
    const ptr = raw[0] === '&' ? raw.slice(1).trim() : raw;
    if (ptr === raw)
        return;
    const value = closeOf(ptr, 0) === ptr.length - 1 && ptr[0] === '(' ? ptr.slice(1, -1).trim() : ptr;
    const m = /^([A-Za-z_]\w*)\s*(->|\.)\s*([A-Za-z_]\w*)$/.exec(value);
    return m ? { base: m[1], access: m[2], field: m[3] } : undefined;
}
// After the caller proof, require the anchor and selected GUID to have been
// exported together, with both interfaces drawn from *one* typed object.
function sameHandleRegistration(text, registration, evidence, anchorField, anchorGuidAliases = new Set([evidence.anchorGuid])) {
    if (!isId.test(anchorField) || !isId.test(evidence.ownerType) || registration.marker ||
        !/^(?:Core)?InstallMultipleProtocolInterfaces\b/.test(text.slice(registration.offset)))
        return false;
    const target = handleEmbeddedAddress(registration.interfaceText);
    if (!target || target.field === anchorField)
        return false;
    const s = cleaned(text);
    const open = s.indexOf('(', registration.offset), end = closeOf(s, open);
    if (open < 0 || end < 0)
        return false;
    const args = split(s, open + 1, end, ',').map(([a, b]) => s.slice(a, b).trim());
    const handle = handleEmbeddedAddress(args[0] ?? '');
    if (!handle || handle.base !== target.base || handle.access !== target.access ||
        [target.field, anchorField].includes(handle.field))
        return false;
    const scope = functionScopes(s).find(f => f.start <= registration.offset && registration.offset < f.end);
    if (!scope)
        return false;
    const before = s.slice(scope.paramsStart, registration.offset);
    const declared = target.access === '->' ? pointerTypes(before, target.base) :
        new Set([...before.matchAll(new RegExp('\\b([A-Za-z_]\\w*)\\s+' + target.base + '\\s*(?=[=;,)])', 'g'))].map(m => m[1]));
    if (declared.size !== 1 || !declared.has(evidence.ownerType))
        return false;
    let companions = 0, exact = 0;
    for (let i = 1; i + 1 < args.length && args[i] !== 'NULL'; i += 2) {
        const guid = addressOf(args[i]);
        if (!guid)
            continue;
        const obj = handleEmbeddedAddress(args[i + 1]);
        if (guid === registration.guid && obj?.base === target.base && obj.access === target.access && obj.field === target.field)
            exact++;
        if (anchorGuidAliases.has(guid)) {
            if (!obj || obj.base !== target.base || obj.access !== target.access || obj.field !== anchorField)
                return false;
            companions++;
        }
    }
    return companions === 1 && exact === 1;
}
function aggregateRootType(s, scope, root, at) {
    if (!isId.test(root))
        return;
    const parameters = s.slice(scope.paramsStart, scope.start);
    const prefix = s.slice(scope.start, at);
    const usePath = handleBlockPath(prefix, prefix.length);
    const decl = new RegExp('\\b(?:struct\\s+|union\\s+)?([A-Za-z_]\\w*)\\s*' +
        '(?:(?:const|CONST|volatile|VOLATILE)\\s+)*(\\*)?\\s*(?:(?:const|CONST|volatile|VOLATILE)\\s+)*\\b' +
        root + '\\s*(?=[=;,)])', 'g');
    const types = [...parameters.matchAll(decl)].map(m => ({ type: m[1], pointer: !!m[2], depth: -1 }));
    for (const m of prefix.matchAll(decl)) {
        const blocks = handleBlockPath(prefix, m.index);
        if (!sameBlocks(blocks, usePath.slice(0, blocks.length)))
            continue;
        // The return token, cast, or multiplication is not an aggregate type.
        if (/^(?:return|sizeof|case|const|CONST|volatile|VOLATILE|void|VOID)$/.test(m[1]))
            continue;
        const head = prefix.slice(0, m.index);
        const boundary = Math.max(head.lastIndexOf(';'), head.lastIndexOf('{'), head.lastIndexOf('}')) + 1;
        if (!/^\s*(?:(?:STATIC|static|const|CONST|volatile|VOLATILE)\s+)*$/.test(head.slice(boundary)))
            continue;
        types.push({ type: m[1], pointer: !!m[2], depth: blocks.length });
    }
    const deepest = Math.max(...types.map(t => t.depth));
    const candidates = types.filter(t => t.depth === deepest);
    return candidates.length === 1 ? candidates[0] : undefined;
}
function fieldExpression(s) {
    const match = /^([A-Za-z_]\w*)((?:\s*(?:\.|->)\s*[A-Za-z_]\w*)+)$/.exec(s.trim());
    if (!match)
        return;
    const fields = [...match[2].matchAll(/(\.|->)\s*([A-Za-z_]\w*)/g)].map(m => ({ name: m[2], access: m[1] }));
    if (fields.length > 6)
        return;
    return { root: match[1], fields };
}
// Capture the complete receiver before the selected member, never a suffix
// borrowed from another object. Scope the root's declaration to this use.
function typedReceiverPath(text, memberOffset) {
    const masked = code(text).slice(0, memberOffset);
    const match = /\b([A-Za-z_]\w*(?:\s*(?:\.|->)\s*[A-Za-z_]\w*)+)\s*(->|\.)\s*$/.exec(masked);
    if (!match || /(?:->|\.|::)\s*$/.test(masked.slice(0, match.index)))
        return;
    const expr = fieldExpression(match[1]);
    if (!expr)
        return;
    const s = cleaned(text);
    const scope = functionScopes(s).find(f => f.start <= match.index && memberOffset < f.end);
    if (!scope)
        return;
    const root = aggregateRootType(s, scope, expr.root, match.index);
    if (!root || (root.pointer ? '->' : '.') !== expr.fields[0].access)
        return;
    return { root: expr.root, ownerType: root.type, pointer: root.pointer, fields: expr.fields,
        offset: match.index, callAccess: match[2] };
}
function receiverAggregates(s, type) {
    if (!isId.test(type) || !s.includes(type))
        return [];
    const tags = new Set([type]);
    for (const match of s.matchAll(/\btypedef\s+(?:struct|union)\s+([A-Za-z_]\w*)\s+([A-Za-z_]\w*)\s*;/g)) {
        if (match[2] === type)
            tags.add(match[1]);
    }
    const matches = [];
    for (const m of s.matchAll(/\b(typedef\s+)?(?:struct|union)\s*(?:([A-Za-z_]\w*)\s*)?\{/g)) {
        const open = m.index + m[0].length - 1, end = closeOf(s, open);
        if (end < 0)
            continue;
        const alias = m[1] && /^\s*([A-Za-z_]\w*)\s*(?=[;,])/.exec(s.slice(end + 1))?.[1];
        if (tags.has(m[2]) || alias === type)
            matches.push({ open, end });
    }
    return matches;
}
function receiverAggregateField(s, range, name) {
    const found = [];
    for (const [a, b] of split(s, range.open + 1, range.end, ';')) {
        const statement = s.slice(a, b);
        const member = new RegExp('\\b' + name + '\\s*$').exec(statement);
        if (!member)
            continue;
        const head = statement.slice(0, member.index);
        const aggregate = /^\s*(?:struct|union)\s*(?:[A-Za-z_]\w*\s*)?\{/.exec(head);
        if (aggregate) {
            const open = a + aggregate[0].length - 1, end = closeOf(s, open);
            const after = end >= 0 ? s.slice(end + 1, a + member.index).trim() : undefined;
            if (after === '' || after === '*')
                found.push({ inline: { open, end }, pointer: after === '*' });
            continue;
        }
        const decl = /^\s*(?:(?:const|CONST|volatile|VOLATILE)\s+)*(?:(?:struct|union)\s+)?([A-Za-z_]\w*)\s*(?:(?:const|CONST|volatile|VOLATILE)\s+)*(\*)?\s*(?:(?:const|CONST|volatile|VOLATILE)\s*)*$/.exec(head);
        if (decl)
            found.push({ type: decl[1], pointer: !!decl[2] });
    }
    return found;
}
// E.g. Outer->Private.Protocol->Method: follow the actual type at every hop.
// Named unions and in-place struct/union fields can both be traversed. A
// similarly named member elsewhere is never used as a fallback.
function resolveReceiverPath(text, path) {
    if (!text.includes(path.ownerType) || !path.fields.length || path.fields.length > 6 ||
        path.fields.some(f => !isId.test(f.name)))
        return;
    const s = cleaned(text);
    let states = [{ type: path.ownerType, pointer: path.pointer }];
    for (const step of path.fields) {
        const next = [];
        for (const state of states) {
            if ((state.pointer ? '->' : '.') !== step.access)
                return;
            const definitions = state.inline ? [state.inline] : receiverAggregates(s, state.type ?? '');
            if (!definitions.length || definitions.length > 8)
                return;
            for (const def of definitions) {
                const field = receiverAggregateField(s, def, step.name);
                if (field.length !== 1)
                    return;
                next.push(field[0]);
            }
        }
        if (!next.length || next.length > 8)
            return;
        states = next;
    }
    if (states.some(state => (state.pointer ? '->' : '.') !== path.callAccess || !state.type ||
        !/(?:^|_)(?:PROTOCOL|PPI)(?:_|$)/i.test(state.type)))
        return;
    const types = new Set(states.map(t => t.type));
    return types.size === 1 ? [...types][0] : undefined;
}
function sameReceiverPath(expr, path) {
    return !!expr && expr.fields.length === path.fields.length &&
        expr.fields.every((f, i) => f.access === path.fields[i].access && f.name === path.fields[i].name);
}
function outputReceiverPath(arg) {
    let value = arg.trim();
    for (let i = 0; i < 6 && value.startsWith('('); i++) {
        const cast = /^\(\s*(?:(?:CONST|const)\s+)?[A-Za-z_]\w*(?:\s*\*)+\s*\)\s*/.exec(value);
        if (cast)
            value = value.slice(cast[0].length);
        else if (closeOf(value, 0) === value.length - 1)
            value = value.slice(1, -1).trim();
        else
            break;
    }
    if (!value.startsWith('&'))
        return;
    value = value.slice(1).trim();
    if (value.startsWith('(') && closeOf(value, 0) === value.length - 1)
        value = value.slice(1, -1).trim();
    return fieldExpression(value);
}
// Identify the GUID used to initialize an exact typed field path. A constructor
// or sibling source can supply a candidate without claiming which allocation
// (or runtime protocol instance) reaches a different function.
function receiverPathLookups(text, path) {
    if (!path.fields.length || !text.includes(path.ownerType) || !/OpenProtocol|HandleProtocol|LocateProtocol/.test(text))
        return [];
    if (!isId.test(path.ownerType) || path.fields.some(f => !isId.test(f.name)))
        return [];
    const s = cleaned(text), scopes = functionScopes(s), found = new Set();
    const lookups = calls(s, /\bgBS\s*->\s*(OpenProtocol|HandleProtocol|LocateProtocol)\s*\(/g).filter(call => call.args.length === (call.api === 'OpenProtocol' ? 6 : 3));
    const compatible = (expr, scope, at) => {
        if (!expr || !sameReceiverPath(expr, path))
            return false;
        const root = aggregateRootType(s, scope, expr.root, at);
        return root?.type === path.ownerType && root.pointer === path.pointer;
    };
    for (const call of lookups) {
        if (found.size >= 8)
            break;
        const guid = addressOf(call.args[call.api === 'LocateProtocol' ? 0 : 1]);
        if (!guid)
            continue;
        const expr = outputReceiverPath(call.args[2]), output = addressOf(call.args[2]);
        const scope = scopes.find(f => f.start <= call.offset && call.offset < f.end);
        if (!scope || (!expr && !output))
            continue;
        if (compatible(expr, scope, call.offset)) {
            found.add(guid);
            continue;
        }
        if (!output)
            continue;
        // The lookup result can be routed through a scoped pointer, as when a
        // newly allocated private device takes ownership of a protocol handle.
        const tailStart = closeOf(s, s.indexOf('(', call.offset)) + 1;
        const tail = s.slice(tailStart, scope.end);
        const sequence = path.fields.map(f => (f.access === '.' ? '\\s*\\.\\s*' : '\\s*->\\s*') + f.name).join('');
        const assign = new RegExp('\\b([A-Za-z_]\\w*)' + sequence + '\\s*=\\s*' + output + '\\s*;', 'g');
        for (const m of tail.matchAll(assign)) {
            const at = tailStart + m.index;
            const before = s.slice(scope.start, at);
            if (!handleStatement(before, before.length) || !noHandlePointerWrite(tail.slice(0, m.index), output))
                continue;
            const blocks = handleBlockPath(s.slice(scope.start, at), call.offset - scope.start);
            if (!sameBlocks(blocks, handleBlockPath(before, before.length).slice(0, blocks.length)))
                continue;
            const root = aggregateRootType(s, scope, m[1], at);
            if (root?.type === path.ownerType && root.pointer === path.pointer)
                found.add(guid);
        }
    }
    return [...found];
}
//# sourceMappingURL=implementationCore.js.map