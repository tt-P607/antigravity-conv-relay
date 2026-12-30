import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_CREATE_MODEL,
  VERIFIED_MODELS,
  buildModelCatalog,
  discoverLocalTranscriptModels,
  resolveModelInput,
} from '../plugin/scripts/model-registry.mjs';

test('verified catalog exposes exactly 22 concrete official models with gemini-helium-high default', () => {
  assert.equal(DEFAULT_CREATE_MODEL, 'gemini-helium-high');
  assert.equal(VERIFIED_MODELS.length, 22);
  assert.ok(VERIFIED_MODELS.some((m) => m.id === 'claude-opus-5-5-high'));
  assert.ok(VERIFIED_MODELS.some((m) => m.id === 'claude-sonnet-5-5-low'));
  assert.ok(VERIFIED_MODELS.some((m) => m.id === 'gemini-pro-orchestrator'));
});

test('resolveModelInput maps UI display names and shorthands accurately', () => {
  assert.equal(resolveModelInput('Gemini Neon (XHigh)').model, 'gemini-4-neon-xhigh');
  assert.equal(resolveModelInput('neon extra').model, 'gemini-4-neon-xhigh');
  assert.equal(resolveModelInput('carbon low').model, 'gemini-4-carbon-low');
  assert.equal(resolveModelInput('he high').model, 'gemini-helium-high');
  assert.equal(resolveModelInput('helium low').model, 'gemini-helium-low');
  assert.equal(resolveModelInput('Claude Opus 5.5 (High)').model, 'claude-opus-5-5-high');
  assert.equal(resolveModelInput('克劳德 sonnet low').model, 'claude-sonnet-5-5-low');
  assert.equal(resolveModelInput('Orchestrator (Neon)').model, 'gemini-pro-orchestrator');
});

test('resolveModelInput rejects opaque tier aliases and unsupported effort levels', () => {
  for (const tier of ['pro', 'flash', 'flash_lite', 'flash-lite']) {
    const r = resolveModelInput(tier);
    assert.equal(r.ok, false, `expected ${tier} to be rejected`);
    assert.match(r.error, /tier_alias_disabled/);
  }

  for (const bad of ['claude-opus-5-5-max', 'claude-sonnet-5-5-max', 'opus max', 'carbon xhigh', 'gemini-4-carbon-xhigh']) {
    const r = resolveModelInput(bad);
    assert.equal(r.ok, false, `expected ${bad} to be rejected`);
    assert.match(r.error, /unsupported_model_effort/);
  }

  const garbage = resolveModelInput('totally-invalid-name');
  assert.equal(garbage.ok, false);
  assert.match(garbage.error, /invalid_model/);
});

test('resolveModelInput passes through future official slugs and auto-discovers transcript models', () => {
  const future = resolveModelInput('gemini-5-nova-high');
  assert.equal(future.ok, true);
  assert.equal(future.model, 'gemini-5-nova-high');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-relay-models-'));
  try {
    const logDir = path.join(tmp, 'brain', 'conv-1', '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-5-preview-high', content: 'ok' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-tiered-high', content: 'skip' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-3.5-flash-lite', content: 'skip' }),
      ].join('\n'),
      'utf8',
    );
    const discovered = discoverLocalTranscriptModels(tmp);
    assert.deepEqual(discovered, ['gemini-5-preview-high']);

    const cat = buildModelCatalog(tmp);
    assert.deepEqual(cat.extra_discovered_models, ['gemini-5-preview-high']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
