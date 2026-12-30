import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { evaluatePluginCompatibility, getDshRuntimeVersion, readPluginMeta } from '@deepseek-ai/dsh-app-boot';
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local';
import * as native from '@deepseek-ai/dsh-tool-registry-native';
import ToolsService from '@deepseek-ai/dsh-tools';
import { parse } from 'yaml';
import manifest from '../package.json' with { type: 'json' };
import { readConfig } from '../tool.js';

const patch = parse(await readFile(new URL('../' + manifest.dsh.bundle.patch, import.meta.url), 'utf8'));
const [row] = patch[0].insert;
const plugin = await import(row.name);

test('rc.2 admits the bundle, resolves localized resources and leaves deployment config unset', () => {
  assert.equal(getDshRuntimeVersion(), '0.4.0-rc.2');
  assert.equal(evaluatePluginCompatibility(manifest), undefined);
  assert.ok(evaluatePluginCompatibility(manifest, {}, '0.5.0'));
  assert.equal(row.name, manifest.name);
  assert.equal(row.id, plugin.name);
  const meta = readPluginMeta(row.name, import.meta.url);
  assert.equal(meta.error, undefined);
  assert.ok(meta.title.zh && meta.title.en && meta.description.zh && meta.description.en);
  assert.match(meta.icon, /^data:image\/svg\+xml;base64,/);
  const cfg = readConfig(row.config, {});
  assert.equal(cfg.baseURL, '');
  assert.equal(cfg.model, '');
  assert.equal(readConfig(row.config, { DSH_HOSTED_IMAGE_API_KEY_ENV: 'MY_REF' }).apiKeyEnv, 'MY_REF');
});

test('native dispatch saves a readable, resized attachment and unload removes the tool', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-image-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  ctx.provide('systemPrompt', { tools() {} });
  ctx.provide('credentials', { resolve: async () => ({ value: 'fixture-key' }) });
  await ctx.plugin(LocalAttachmentStore, { dshHome: dir, normalizedImageMaxDimension: 4 });
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEElEQVR4nGNgiNqCHQ0tCQAzTkOB6E4hAwAAAABJRU5ErkJggg==';
  const server = createServer((req, res) => {
    req.resume();
    const output = [{ type: 'image_generation_call', status: 'completed', result: image }];
    const event = { type: 'response.completed', response: { status: 'completed', output } };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify(event)}\n\n`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const config = { baseURL: `http://127.0.0.1:${server.address().port}/v1`, model: 'fixture', timeoutMs: 5000 };
  const fiber = ctx.plugin(plugin, config);
  await ctx.plugin(ToolsService);
  await fiber;
  await ctx.plugin(native);
  const tools = ctx.get('tools');
  assert.deepEqual(tools.getAll().map(tool => tool.name), ['generate_image']);
  const { results } = await tools.execute({
    calls: [{ type: 'tool-call', id: 'fixture-1', name: 'generate_image', arguments: '{"prompt":"blue square"}' }],
    signal: AbortSignal.timeout(10000),
  });
  const { result } = results[0];
  assert.equal(result.isError, false, result.content[0].text);
  const block = result.content[1];
  assert.equal(block.type, 'image');
  assert.equal(block.attachment.width, 4);
  assert.deepEqual(block.attachment.originalDimensions, { width: 8, height: 8 });
  await ctx.get('attachments').readImage(block.attachment);
  await fiber.dispose();
  assert.equal(tools.get('generate_image'), undefined);
  await ctx.plugin(plugin, config);
  assert.equal(tools.getAll().length, 1);
});
