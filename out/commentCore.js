"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.projectDate = projectDate;
exports.commentPair = commentPair;
exports.lastSelectedLine = lastSelectedLine;
exports.wrapComment = wrapComment;
function projectDate(date) {
    return `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`;
}
function commentPair(style, action, content, name, counter, date) {
    if (style === 'lcfc') {
        if (!content.trim() || /[\r\n]/.test(content))
            throw new Error('LCFC content must be a non-empty single line.');
        return [`//>> ${content}`, `//<< ${content}`];
    }
    if (!name.trim() || /[\r\n]/.test(name))
        throw new Error('Project name must be a non-empty single line.');
    if (!Number.isSafeInteger(counter) || counter < 0 || counter >= Number.MAX_SAFE_INTEGER) {
        throw new Error('Project counter must be a non-negative safe integer.');
    }
    const tag = `${projectDate(date)}-${name}${String(counter).padStart(6, '0')}-${action.toLowerCase()}`;
    return [`//[-start-${tag}]//`, `//[-end-${tag}]//`];
}
/** A selection ending at column zero excludes that final line. */
function lastSelectedLine(start, end, endCharacter) {
    return end > start && endCharacter === 0 ? end - 1 : end;
}
function wrapComment(text, pair, indent, eol) {
    return `${indent}${pair[0]}${eol}${text}${eol}${indent}${pair[1]}`;
}
//# sourceMappingURL=commentCore.js.map