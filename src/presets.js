import { contentRevision } from './source.js';
import { ForgingError } from './records.js';
import { captureResources, validateResources } from './resources.js';
import { compatibleTools, presetTools, toolAliases } from './host.js';

// Only assets shipped by DSH move with the application. A project skill
// shadowing a bundled name must never replace an existing pinned skill.
function hostAsset(skill) {
  const path = skill.resourceBase?.path?.replaceAll('\\', '/');
  if (!path) return false;
  if (skill.name === 'dsh-doc' && skill.provider === 'filesystem')
    return path.endsWith('/@deepseek-ai/dsh-agent-preset/skills/dsh-doc');
  return skill.provider === 'dsh-office' && skill.source === 'bundled' &&
    path.endsWith('/@deepseek-ai/dsh-skill-office/assets/' + skill.name);
}

const officeSkills = ['office-docx', 'office-pptx', 'office-xlsx'];

export function capabilityAliases(skills) {
  const merged = skills.some(skill => skill.name === 'office' && hostAsset(skill));
  const aliases = merged ? officeSkills.filter(name => !skills.some(skill => skill.name === name)) : [];
  return { tools: toolAliases, skills: Object.fromEntries(aliases.map(name => [name, 'office'])) };
}

export const PRESET_PREFIX = 'session-forging-';
export const sparkPresetName = spark => '火种 · ' + spark.name;
export const isForgingPreset = id => typeof id === 'string' && (id.startsWith(PRESET_PREFIX) || id.startsWith('火种 · '));
export const presetId = plan => plan.displayPreset ?? PRESET_PREFIX + contentRevision(plan);

/** Read trusted native declarations through DSH; source JSON never supplies executable rows. */
export async function capturePreset(ctx, spark, cwd, previous) {
  const base = spark.runtime?.preset ?? 'standard';
  const { content } = await ctx.agentPresets.readDocument(base);
  const include = await ctx.loader.import('@deepseek-ai/cordis-plugin-include');
  const rows = include.parseEntryYaml ? include.parseEntryYaml(content)
    : (await ctx.loader.import('js-yaml')).load(content, { schema: include.entryListSchema });
  if (!Array.isArray(rows)) throw new ForgingError('INVALID_PRESET', 'Native Preset has no plugin list.');
  const lease = await ctx.agentPresets.acquireScope(base);
  try {
    const tools = await presetTools(ctx, lease.key, rows);
    const names = ctx.tools.getAll ? compatibleTools(spark.components.tools) : spark.components.tools;
    const selected = names.map(name => {
      const tool = tools.find(tool => tool.name === name);
      if (!tool) throw new ForgingError('TOOL_UNAVAILABLE', `Tool is unavailable in ${base}: ${name}`);
      return tool;
    });
    const skills = [];
    for (const name of spark.components.skills) {
      const pinned = previous?.skills.find(item => item.name === name);
      if (pinned && !hostAsset(pinned)) {
        skills.push(pinned);
        continue;
      }
      let skill = await ctx.skills.get(name, { scope: lease.key, cwd });
      if (!skill && ctx.tools.getAll && officeSkills.includes(name)) {
        skill = await ctx.skills.get('office', { scope: lease.key, cwd });
        if (skill && !hostAsset(skill)) skill = undefined;
      }
      if (!skill || (pinned && !hostAsset(skill))) throw new ForgingError('SKILL_UNAVAILABLE', `Skill is unavailable in ${base}: ${name}`);
      if (!skills.some(existing => existing.name === skill.name)) skills.push(skill);
    }
    if (previous) {
      const bundled = new Set(previous.skills.filter(hostAsset).map(skill => skill.resourceBase.path));
      await validateResources(previous.resources.filter(resource => !bundled.has(resource.path)));
    }
    return { base, rows, tools: selected, skills, resources: await captureResources(skills),
      ...(ctx.tools.getAll ? { registryVersion: 1 } : {}) };
  } finally { await lease[Symbol.asyncDispose](); }
}

export function definition(plan, composition = plan.composition) {
  const { spark } = plan.binding;
  const clean = rows => rows.flatMap(row => {
    if (['@deepseek-ai/dsh-persona', '@deepseek-ai/dsh-skill', '@deepseek-ai/dsh-skill-filesystem'].includes(row.name)) return [];
    if (row.group && Array.isArray(row.config)) return [{ ...row, config: clean(row.config) }];
    if (composition.registryVersion && row.name === '@deepseek-ai/dsh-tool-registry-ptc')
      return [{ ...row, name: new URL('./ptc.js', import.meta.url).href }];
    if (composition.registryVersion && row.name === '@deepseek-ai/dsh-tool-web') {
      const overrides = Object.entries(spark.energon.web).filter(([, value]) => value !== null);
      return [{ ...row, config: { ...row.config, ...Object.fromEntries(overrides) } }];
    }
    return [row];
  });
  return {
    id: presetId(plan), name: spark.name,
    plugins: [{ name: 'cordis:group', group: true, isolate: { skills: true, forgingPtc: true }, config: [
      { name: '@deepseek-ai/dsh-skill' },
      ...clean(structuredClone(composition.rows)),
      { name: '@deepseek-ai/dsh-persona', config: {
        prefix: spark.persona, complete: spark.runtime?.complete ?? false,
        includeRuntimeContext: spark.runtime?.includeRuntimeContext ?? true,
      } },
      { name: new URL('./capabilities.js', import.meta.url).href, config: { sessionId: plan.binding.sessionId, council: !!spark.council?.enabled, leader: !!spark.matrix, skills: composition.skills, complete: spark.runtime?.complete ?? false } },
    ] }],
  };
}
