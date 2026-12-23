"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.nestedProtocolCall = nestedProtocolCall;
exports.nestedProtocolSlot = nestedProtocolSlot;
exports.nestedProtocolBindings = nestedProtocolBindings;
const implementationCore_1 = require("./implementationCore");
const id = /^[A-Za-z_]\w*$/;
const api = /(?:^|_)(?:PROTOCOL|PPI)(?:_|$)/i;
// The last arrow enters the outer installed protocol; dots after it enter
// by-value fields (e.g. protocol->Mem.Write). Find the installed type before
// that arrow, not the type of the nested Mem aggregate.
function nestedProtocolCall(text, at, member) {
    if (!id.test(member) || !/\.\s*$/.test((0, implementationCore_1.code)(text).slice(0, at)))
        return;
    const path = (0, implementationCore_1.typedReceiverPath)(text, at);
    if (!path || path.callAccess !== '.')
        return;
    const arrow = path.fields.map(f => f.access).lastIndexOf('->');
    if (arrow < 0)
        return;
    const fields = [...path.fields.slice(arrow).map(f => f.name), member];
    if (arrow === 0)
        return api.test(path.ownerType) ? { type: path.ownerType, fields } : undefined;
    return { receiver: { ...path, fields: path.fields.slice(0, arrow), callAccess: '->' }, fields };
}
// Each intermediate field must be a named struct stored by value. Refuse
// conflicting typedefs, array fields, pointer fields or an unknown member.
function nestedProtocolSlot(header, type, fields) {
    if (!id.test(type) || !fields.every(n => id.test(n)) || fields.length < 2 || fields.length > 6 ||
        !header.includes(type))
        return;
    const s = (0, implementationCore_1.cleaned)(header), indexes = [];
    let current = type;
    for (const [depth, name] of fields.entries()) {
        const checked = [...(0, implementationCore_1.layouts)(header, current)];
        if (checked.length !== 1)
            return;
        const positions = checked[0].fields.flatMap(({ name: field, pos }, index) => field === name ? [{ pos, index }] : []);
        if (positions.length !== 1)
            return;
        const { pos, index } = positions[0];
        const start = Math.max(s.lastIndexOf(';', pos), s.lastIndexOf('{', pos)) + 1;
        const head = s.slice(start, pos).trim();
        const declared = /^(?:(?:const|CONST|volatile|VOLATILE)\s+)*([A-Za-z_]\w*)$/.exec(head)?.[1];
        if (!declared)
            return;
        indexes.push(index);
        if (depth === fields.length - 1) {
            if (!new RegExp('\\(\\s*(?:(?:EFIAPI|__cdecl)\\s+)?\\*\\s*' + declared + '\\s*\\)\\s*\\(').test(s))
                return;
        }
        else
            current = declared;
    }
    return { fields: [...fields], indexes };
}
function nestedProtocolBindings(source, type, slot, external = false) {
    if (!id.test(type) || !source.includes(type) || slot.fields.length !== slot.indexes.length ||
        slot.fields.length < 2 || !slot.fields.every(n => id.test(n)))
        return [];
    const s = (0, implementationCore_1.cleaned)(source), original = (0, implementationCore_1.code)(source), out = [];
    for (const candidate of (0, implementationCore_1.protocolTables)(source, undefined, external)) {
        if (candidate.type !== type)
            continue;
        const init = new RegExp('^' + candidate.instance + '\\s*=\\s*\\{').exec(s.slice(candidate.offset));
        if (!init)
            continue;
        let open = candidate.offset + init[0].length - 1;
        const end = (0, implementationCore_1.closeOf)(s, open);
        if (end < 0 || original.slice(open, end).includes('#'))
            continue;
        let matched = true;
        for (let depth = 0; depth < slot.fields.length - 1; depth++) {
            const end = (0, implementationCore_1.closeOf)(s, open);
            if (end < 0) {
                matched = false;
                break;
            }
            const parts = (0, implementationCore_1.split)(s, open + 1, end, ',');
            const named = parts.some(([a, b]) => /^\s*[.\[]/.test(s.slice(a, b)));
            const found = parts.flatMap(([a, b], index) => {
                const brace = /^\s*(?:\.\s*([A-Za-z_]\w*)\s*=\s*)?\{/.exec(s.slice(a, b));
                if (!brace || (named ? brace[1] !== slot.fields[depth] : index !== slot.indexes[depth]))
                    return [];
                return [a + brace[0].length - 1];
            });
            if (found.length !== 1) {
                matched = false;
                break;
            }
            open = found[0];
        }
        if (!matched)
            continue;
        const leaf = slot.fields.length - 1;
        const hits = (0, implementationCore_1.tableSlots)(original, s, open).filter(b => b.member ? b.member === slot.fields[leaf] : b.index === slot.indexes[leaf]);
        if (hits.length === 1)
            out.push({ name: hits[0].name, offset: hits[0].offset, instance: candidate.instance });
    }
    return out;
}
//# sourceMappingURL=implementationNestedSlot.js.map