export type CommentAction = 'ADD' | 'MODIFY' | 'REMOVE';
export type CommentStyle = 'lcfc' | 'project';

export function projectDate(date: Date): string {
    return `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`;
}

export function commentPair(style: CommentStyle, action: CommentAction, content: string,
                            name: string, counter: number, date: Date): [string, string] {
    if (style === 'lcfc') {
        if (!content.trim() || /[\r\n]/.test(content)) throw new Error('LCFC content must be a non-empty single line.');
        return [`//>> ${content}`, `//<< ${content}`];
    }
    if (!name.trim() || /[\r\n]/.test(name)) throw new Error('Project name must be a non-empty single line.');
    if (!Number.isSafeInteger(counter) || counter < 0 || counter >= Number.MAX_SAFE_INTEGER) {
        throw new Error('Project counter must be a non-negative safe integer.');
    }
    const tag = `${projectDate(date)}-${name}${String(counter).padStart(6, '0')}-${action.toLowerCase()}`;
    return [`//[-start-${tag}]//`, `//[-end-${tag}]//`];
}

/** A selection ending at column zero excludes that final line. */
export function lastSelectedLine(start: number, end: number, endCharacter: number): number {
    return end > start && endCharacter === 0 ? end - 1 : end;
}

export function wrapComment(text: string, pair: [string, string], indent: string, eol: string): string {
    return `${indent}${pair[0]}${eol}${text}${eol}${indent}${pair[1]}`;
}
