import type { ResolveInput, ResolveOutput, Resolver, SymbolIndex } from '../../core/types.js';

export class JavaResolver implements Resolver {
  constructor(private readonly index: SymbolIndex) {}
  resolve(_input: ResolveInput): ResolveOutput {
    throw new Error('JavaResolver not implemented yet');
  }
}
