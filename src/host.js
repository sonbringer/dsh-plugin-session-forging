import { ForgingError } from './records.js';

export function modelCatalog(ctx) {
  const controller = ctx.get('modelController');
  if (controller) return controller.catalog();
  if (ctx.sessionController.modelCatalog) return ctx.sessionController.modelCatalog();
  throw new ForgingError('MODEL_UNAVAILABLE', 'DSH 的模型目录服务尚未就绪。');
}

// DSH 0.3 provides these only to individual agents, after checking their route,
// loaded skills, or mode. A preset lease has no agent and cannot activate them.
function conditionalTools(ctx, rows) {
  const names = new Set(ctx.tools.getAll()
    .filter(tool => ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update'].includes(tool.name))
    .map(tool => tool.name));
  function visit(entries) {
    for (const row of entries) {
      if (row.disabled === true) continue;
      if (row.group && Array.isArray(row.config)) visit(row.config);
      if (row.name === '@deepseek-ai/dsh-tool-web') {
        if (row.config?.search !== false) names.add('web_search');
        if (row.config?.fetch) names.add('web_fetch');
      }
      if (row.name === '@deepseek-ai/dsh-tool-document') {
        for (const name of ['document_render', 'document_convert', 'document_recalculate']) names.add(name);
      }
      if (row.name === '@deepseek-ai/dsh-plan-mode') names.add('exit_plan_mode');
    }
  }
  visit(rows);
  return names;
}

// cwd now belongs to the Session. Never substitute a broader tool such as bash.
export const toolAliases = Object.freeze({
  working_directory: null,
  office_render: 'document_render',
  office_convert: 'document_convert',
  office_recalculate: 'document_recalculate',
});

export function compatibleTools(names) {
  const mapped = names.map(name => Object.hasOwn(toolAliases, name) ? toolAliases[name] : name);
  return [...new Set(mapped.filter(name => name !== null))];
}

export async function presetTools(ctx, key, rows) {
  if (!ctx.tools.getAll) return ctx.tools.schemas(key);
  const { projectToolSchema } = await ctx.loader.import('@deepseek-ai/dsh-tools');
  let definitions = ctx.tools.getAll(key);
  if (definitions.some(tool => tool.name === 'run_code')) {
    // Inspect the inherited bindings in a disposable child. The host's PTC
    // root only lists its transport and forbids restricting that name.
    const { createScope } = await ctx.loader.import('@deepseek-ai/dsh-scope');
    const { NativeToolRegistry } = await ctx.loader.import('@deepseek-ai/dsh-tools/pipeline');
    const viewer = {};
    const scope = createScope(ctx, viewer, { parent: key });
    try {
      scope.ctx.tools.setRoot(new NativeToolRegistry());
      definitions = scope.ctx.tools.getAll(viewer);
    } finally {
      await scope.dispose();
    }
  }
  const tools = definitions.map(tool => projectToolSchema(tool, true));
  for (const name of conditionalTools(ctx, rows)) {
    if (!tools.some(tool => tool.name === name))
      tools.push({ name, conditional: true, description: '由 DSH 根据当前模型、技能或会话模式按需启用。' });
  }
  return tools;
}

export async function agentTools(forging, agent) {
  const { tools } = agent.ctx;
  if (!tools.getAll) return tools.schemas(agent);
  const { projectToolSchema } = await forging.ctx.loader.import('@deepseek-ai/dsh-tools');
  const registry = forging.runtime.agentPresets.serviceFor(agent, 'forgingPtc');
  const entries = tools.getAll(agent);
  if (registry) {
    if (entries.length !== 1 || entries[0].name !== 'run_code')
      throw new ForgingError('TOOLS_CHANGED', 'Unexpected PTC root tool selection.');
    return registry.bindings(agent).map(tool => projectToolSchema(tool, true));
  }
  return entries.map(tool => projectToolSchema(tool, true));
}
