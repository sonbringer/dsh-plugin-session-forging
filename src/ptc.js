// Keep the host's program transport and expose its bindings only inside this
// private preset so the same allowlist audit applies to PTC and native calls.
export const inject = ['loader', 'tools', 'systemPrompt', 'ptcRuntime'];

export async function apply(ctx, config) {
  const { PtcToolRegistry } = await ctx.loader.import('@deepseek-ai/dsh-tool-registry-ptc');
  const registry = new PtcToolRegistry(ctx, { name: 'run_code', config, host: 'bound' });
  registry.mountRoot();
  ctx.provide('forgingPtc', registry);
}
