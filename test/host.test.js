import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentTools, compatibleTools, modelCatalog } from '../src/host.js';
import { capabilityAliases, capturePreset, definition, presetId } from '../src/presets.js';
import { captureResources } from '../src/resources.js';
import { SessionForging } from '../src/forging.js';

function fixture(skills = {}) {
  const rows = [
    { name: '@deepseek-ai/dsh-tool-web', config: { fetch: true, searchMaxQueries: 4 } },
    { name: '@deepseek-ai/dsh-tool-document' },
    { name: '@deepseek-ai/dsh-plan-mode', disabled: true },
  ];
  return {
    agentPresets: {
      readDocument: async () => ({ content: rows }),
      acquireScope: async () => ({ key: {}, [Symbol.asyncDispose]() {} }),
    },
    workspaceRegistry: { get: () => ({ path: '/project' }) },
    loader: { import: async () => ({ parseEntryYaml: value => value, projectToolSchema: tool => tool }) },
    skills: { get: async name => skills[name] },
    tools: { getAll: () => [{ name: 'read' }, { name: 'write' }] },
  };
}

const spark = {
  name: 'Review', persona: '', components: { tools: ['working_directory', 'office_render', 'web_fetch', 'read'], skills: [] },
  energon: { web: { searchMaxQueries: null, fetchTimeoutMs: 5000 } },
};

test('select the new catalog when available, retaining the earlier session controller', async () => {
  const ctx = { get: () => undefined, sessionController: { modelCatalog: () => 'old' } };
  assert.equal(await modelCatalog(ctx), 'old');
  ctx.get = name => name === 'modelController' && { catalog: () => 'new' };
  assert.equal(await modelCatalog(ctx), 'new');
});

test('registry capture maps only selected tools, preserving web settings within a private preset', async () => {
  const ctx = fixture();
  assert.deepEqual(compatibleTools(['office_render', 'document_render', 'working_directory']), ['document_render']);
  const composition = await capturePreset(ctx, spark);
  assert.deepEqual(composition.tools.map(t => t.name), ['document_render', 'web_fetch', 'read']);
  assert.equal(composition.tools[1].conditional, true);
  const plan = { binding: { spark }, composition };
  const web = definition(plan).plugins[0].config.find(r => r.name.endsWith('dsh-tool-web'));
  assert.deepEqual(web.config, { fetch: true, searchMaxQueries: 4, fetchTimeoutMs: 5000 });
  assert.equal(composition.rows[0].config.fetchTimeoutMs, undefined);
  for (const name of ['exit_plan_mode', 'absent', 'run_code']) {
    await assert.rejects(capturePreset(ctx, { components: { tools: [name], skills: [] } }), { code: 'TOOL_UNAVAILABLE' });
  }
});

test('older host keeps the previous tool names and does not write a registry snapshot', async () => {
  const ctx = fixture();
  ctx.tools = { schemas: () => spark.components.tools.map(name => ({ name })) };
  const composition = await capturePreset(ctx, spark);
  assert.equal(composition.registryVersion, undefined);
  assert.deepEqual(composition.tools.map(t => t.name), spark.components.tools);
});

test('0.2 upgrade keeps the plan immutable and reuses the saved adaptation across restarts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'forging-upgrade-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, '@deepseek-ai/dsh-skill-office/assets/office');
  await mkdir(path, { recursive: true });
  const office = { name: 'office', provider: 'dsh-office', source: 'bundled', resourceBase: { kind: 'directory', path } };
  const old = { ...office, name: 'office-docx', resourceBase: { ...office.resourceBase, path: path + '-docx' } };
  const custom = { name: 'project', body: 'original' };
  const ctx = fixture({ office, project: { name: 'project', body: 'changed' } });
  const plan = { binding: { sessionId: 'one', spark: { ...spark, components: { ...spark.components, skills: ['office-docx','office','project'] } } },
    composition: { skills: [old, office, custom], resources: [{ path: old.resourceBase.path }] } };
  const previous = structuredClone(plan), id = presetId(plan);
  assert.equal(capabilityAliases([office]).skills['office-docx'], 'office');
  const migrated = await new SessionForging(ctx, root).compositionFor(plan);
  assert.deepEqual(migrated.skills, [office, custom]);
  assert.deepEqual(plan, previous);
  assert.equal(presetId(plan), id);
  ctx.agentPresets.readDocument = () => assert.fail('must not reacquire presets');
  assert.deepEqual(await new SessionForging(ctx, root).compositionFor(previous), migrated);
});

test('project skills cannot stand in for bundled assets or silently change their fixed resources', async t => {
  const root = await mkdtemp(join(tmpdir(), 'forging-assets-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = { name: 'office', resourceBase: { kind: 'directory', path: root } };
  const ctx = fixture({ office: project });
  const select = name => ({ components: { tools: [], skills: [name] } });
  assert.deepEqual(capabilityAliases([project]).skills, {});
  await assert.rejects(capturePreset(ctx, select('office-docx')), { code: 'SKILL_UNAVAILABLE' });
  const previous = { skills: [project], resources: await captureResources([project]) };
  await writeFile(join(root, 'README.md'), 'changed');
  await assert.rejects(capturePreset(ctx, select('office'), root, previous), { code: 'SKILL_RESOURCES_CHANGED' });
});

test('PTC checks bindings and rejects additional top-level tools', async () => {
  const ctx = fixture(), registry = { bindings: () => [{ name: 'read' }] };
  const forging = { ctx, runtime: { agentPresets: { serviceFor: () => registry } } };
  const agent = { ctx: { tools: { getAll: () => [{ name: 'run_code' }] } } };
  assert.deepEqual(await agentTools(forging, agent), [{ name: 'read' }]);
  agent.ctx.tools.getAll = () => [{ name: 'run_code' }, { name: 'write' }];
  await assert.rejects(agentTools(forging, agent), { code: 'TOOLS_CHANGED' });
});
