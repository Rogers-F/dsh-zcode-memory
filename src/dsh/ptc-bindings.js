// SPDX-License-Identifier: Apache-2.0
// rc.5 exposes definitions, but not their registration owners. The shipped
// tool-fs plugin always registers each enabled file tool in its own layer;
// ToolsService rejects duplicates in that layer. A schema/name is not proof.
const sdk = await Promise.all([
  import('@deepseek-ai/dsh-tool-fs'), import('@deepseek-ai/dsh-scope'),
]).then(([files,scope]) => ({apply:files.apply,scopeOf:scope.scopeOf})).catch(() => undefined);

export function originalService(value) {
  const seen=new Set();
  while(value?.[Symbol.for('cordis.original')]) {
    if(seen.has(value))return undefined;
    seen.add(value);value=value[Symbol.for('cordis.original')];
  }
  return value;
}

export function nativeFileBinding(ctx,name,agent,toolSet,api=sdk) {
  if(!api)return;
  const def=ctx.tools.executable(name,agent,toolSet),fs=originalService(ctx.get('fs'));
  if(!def||!fs)return;
  for(const fiber of ctx.registry?.get(api.apply)?.fibers??[]){
    // Cordis FiberState.ACTIVE = 2 in the supported host ABI (const enum).
    if(fiber.state!==2||fiber.uid==null||fiber.effectiveConfig?.[name]!==true)continue;
    if(originalService(fiber.ctx.get('tools'))!==originalService(ctx.tools)||originalService(fiber.ctx.get('fs'))!==fs)continue;
    const declared=ctx.tools.executable(name,api.scopeOf(fiber.ctx));
    if(declared===def)return def;
  }
}
