import { ModuleIndex, Phase, ServiceRole, SourceArchitecture } from './uefiModules';
import type { Uri } from 'vscode';

export interface ProviderEvidence {
    owned: boolean;
    phase: boolean;
    core: boolean;
    architecture: 'source-match' | 'matches' | 'unknown' | 'advisory-conflict';
}

function intersects(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
    return [...a].some(arch=>b.has(arch));
}

export function compareProviderEvidence(a?:ProviderEvidence, b?:ProviderEvidence): number {
    if (!a || !b) return Number(!!b)-Number(!!a);
    const rank = {'source-match':3,matches:2,unknown:1,'advisory-conflict':0};
    return Number(b.core)-Number(a.core) || rank[b.architecture]-rank[a.architecture] ||
        Number(b.phase)-Number(a.phase) || Number(b.owned)-Number(a.owned);
}

// One policy for every provider discovery path: phase/host/core are hard
// boundaries; architecture comments influence ordering but are not build truth.
export class ImplementationScope {
    private readonly evidence = new Map<string, Promise<ProviderEvidence | undefined>>();
    constructor(private modules:ModuleIndex, private caller:Uri, private phase:Phase|undefined,
        private role?:ServiceRole) {}

    private callerContext?: Promise<{host:boolean; architecture:SourceArchitecture}>;
    private context() {
        return this.callerContext ??= Promise.all([
            this.modules.hostOnly(this.caller), this.modules.sourceArchitecture(this.caller),
        ]).then(([host,architecture])=>({host,architecture}));
    }

    provider(file:Uri) {
        const id=file.toString();
        let evidence=this.evidence.get(id);
        if (!evidence) {
            evidence=this.inspect(file);
            this.evidence.set(id,evidence);
        }
        return evidence;
    }

    private async inspect(file:Uri): Promise<ProviderEvidence|undefined> {
        const ctx=await this.context();
        if (!await this.modules.accepts(file,this.phase) || (!ctx.host && await this.modules.hostOnly(file))) return;
        const [core,arc,phase,owned]=await Promise.all([
            this.role ? this.modules.serviceOwner(file,this.role) : undefined,
            this.modules.sourceArchitecture(file),this.modules.phase(file),this.modules.owned(file),
        ]);
        if (core===false) return;
        const lhs=ctx.architecture,rhs=arc;
        if (lhs.exact && rhs.exact && !intersects(lhs.exact,rhs.exact)) return;
        const a=lhs.exact ?? lhs.hint, b=rhs.exact ?? rhs.hint;
        const architecture = !a || !b ? 'unknown' : intersects(a,b) ? (rhs.exact ? 'source-match' : 'matches') : 'advisory-conflict';
        return {owned,phase:!!this.phase && phase===this.phase,core:core===true,architecture};
    }
}
