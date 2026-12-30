import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_CREATE_MODEL = 'gemini-helium-high';

export const VERIFIED_MODELS = [
  // Gemini 4 Neon (4 thinking levels)
  { id: 'gemini-4-neon-xhigh', family: 'Gemini Neon', effort: 'xhigh (Extra)', verified: true },
  { id: 'gemini-4-neon-high', family: 'Gemini Neon', effort: 'high', verified: true },
  { id: 'gemini-4-neon-medium', family: 'Gemini Neon', effort: 'medium', verified: true },
  { id: 'gemini-4-neon-low', family: 'Gemini Neon', effort: 'low', verified: true },

  // Gemini 4 Carbon (3 thinking levels)
  { id: 'gemini-4-carbon-high', family: 'Gemini Carbon', effort: 'high', verified: true },
  { id: 'gemini-4-carbon-medium', family: 'Gemini Carbon', effort: 'medium', verified: true },
  { id: 'gemini-4-carbon-low', family: 'Gemini Carbon', effort: 'low', verified: true },

  // Gemini Helium (4 thinking levels)
  { id: 'gemini-helium-xhigh', family: 'Gemini Helium', effort: 'xhigh (Extra)', verified: true },
  { id: 'gemini-helium-high', family: 'Gemini Helium', effort: 'high', verified: true },
  { id: 'gemini-helium-medium', family: 'Gemini Helium', effort: 'medium', verified: true },
  { id: 'gemini-helium-low', family: 'Gemini Helium', effort: 'low', verified: true },

  // Gemini 4 Hydrogen (4 thinking levels)
  { id: 'gemini-4-hydrogen-xhigh', family: 'Gemini Hydrogen', effort: 'xhigh (Extra)', verified: true },
  { id: 'gemini-4-hydrogen-high', family: 'Gemini Hydrogen', effort: 'high', verified: true },
  { id: 'gemini-4-hydrogen-medium', family: 'Gemini Hydrogen', effort: 'medium', verified: true },
  { id: 'gemini-4-hydrogen-low', family: 'Gemini Hydrogen', effort: 'low', verified: true },

  // Claude Opus 5.5 (3 verified thinking levels)
  { id: 'claude-opus-5-5-high', family: 'Claude Opus 5.5', effort: 'high', verified: true },
  { id: 'claude-opus-5-5-medium', family: 'Claude Opus 5.5', effort: 'medium', verified: true },
  { id: 'claude-opus-5-5-low', family: 'Claude Opus 5.5', effort: 'low', verified: true },

  // Claude Sonnet 5.5 (3 verified thinking levels)
  { id: 'claude-sonnet-5-5-high', family: 'Claude Sonnet 5.5', effort: 'high', verified: true },
  { id: 'claude-sonnet-5-5-medium', family: 'Claude Sonnet 5.5', effort: 'medium', verified: true },
  { id: 'claude-sonnet-5-5-low', family: 'Claude Sonnet 5.5', effort: 'low', verified: true },

  // Orchestrator (planner + executor)
  { id: 'gemini-pro-orchestrator', family: 'Orchestrator', effort: 'auto (planner+executor)', verified: true },
];

const KNOWN_IDS = new Set(VERIFIED_MODELS.map((m) => m.id));

const BLOCKED_SILENT_FALLBACK_SLUGS = {
  'claude-opus-5-5-max': 'claude-opus-5-5 当前仅支持 low / medium / high（传 max 会被官方静默退回为 Hydrogen），请改用 claude-opus-5-5-high。',
  'claude-sonnet-5-5-max': 'claude-sonnet-5-5 当前仅支持 low / medium / high（传 max 会被官方静默退回为 Hydrogen），请改用 claude-sonnet-5-5-high。',
  'gemini-4-carbon-xhigh': 'gemini-4-carbon 仅支持 low / medium / high（无 xhigh 档位），请改用 gemini-4-carbon-high。',
};

const REJECTED_TIER_ALIASES = new Set(['pro', 'flash', 'flash_lite', 'flash-lite', 'flashlite']);

const EFFORT_NORMALIZE = {
  low: 'low',
  l: 'low',
  低: 'low',
  medium: 'medium',
  med: 'medium',
  m: 'medium',
  中: 'medium',
  high: 'high',
  h: 'high',
  高: 'high',
  xhigh: 'xhigh',
  extra: 'xhigh',
  'extra-high': 'xhigh',
  extrahigh: 'xhigh',
  xh: 'xhigh',
  超高: 'xhigh',
  极高: 'xhigh',
  max: 'max',
};

const FAMILY_RULES = {
  neon: { prefix: 'gemini-4-neon', defaultEffort: 'high', efforts: ['low', 'medium', 'high', 'xhigh'] },
  carbon: { prefix: 'gemini-4-carbon', defaultEffort: 'high', efforts: ['low', 'medium', 'high'] },
  helium: { prefix: 'gemini-helium', defaultEffort: 'high', efforts: ['low', 'medium', 'high', 'xhigh'] },
  he: { prefix: 'gemini-helium', defaultEffort: 'high', efforts: ['low', 'medium', 'high', 'xhigh'] },
  hydrogen: { prefix: 'gemini-4-hydrogen', defaultEffort: 'high', efforts: ['low', 'medium', 'high', 'xhigh'] },
  opus: { prefix: 'claude-opus-5-5', defaultEffort: 'high', efforts: ['low', 'medium', 'high'] },
  sonnet: { prefix: 'claude-sonnet-5-5', defaultEffort: 'high', efforts: ['low', 'medium', 'high'] },
};

const DIRECT_ALIASES = {
  orchestrator: 'gemini-pro-orchestrator',
  'orchestrator (neon)': 'gemini-pro-orchestrator',
  'orchestrator (carbon)': 'gemini-pro-orchestrator',
  'orchestrator-neon': 'gemini-pro-orchestrator',
  'orchestrator-carbon': 'gemini-pro-orchestrator',
  'gemini-neon-orchestrator': 'gemini-pro-orchestrator',
  'gemini-carbon-orchestrator': 'gemini-pro-orchestrator',
};

export function discoverLocalTranscriptModels(appDataDir, maxFiles = 60) {
  const brainDir = path.join(appDataDir, 'brain');
  if (!fs.existsSync(brainDir)) return [];

  const candidates = [];
  let entries;
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const tp = path.join(brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const st = fs.statSync(tp);
      if (st.isFile() && st.size > 0) {
        candidates.push({ tp, mtimeMs: st.mtimeMs });
      }
    } catch {
      // ignore missing transcript
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const discovered = new Set();
  const modelRe = /"model"\s*:\s*"([a-z0-9._-]+)"/gi;

  for (const item of candidates.slice(0, maxFiles)) {
    try {
      const content = fs.readFileSync(item.tp, 'utf8');
      let m;
      while ((m = modelRe.exec(content)) !== null) {
        const id = m[1];
        if (!id) continue;
        if (id.includes('-tiered-') || id === 'gemini-3.5-flash-lite') continue;
        discovered.add(id);
      }
    } catch {
      // ignore unreadable file
    }
  }
  return Array.from(discovered).sort();
}

export function resolveModelInput(rawInput, discoveredIds = []) {
  const original = String(rawInput ?? '').trim();
  if (!original) {
    return { ok: true, model: '', normalized_from: '', note: '' };
  }

  const lower = original.toLowerCase();

  if (REJECTED_TIER_ALIASES.has(lower)) {
    return {
      ok: false,
      error:
        `tier_alias_disabled: 不使用模糊档位名 "${original}"，请直接传具体官方模型名` +
        `（如 gemini-4-neon-xhigh、gemini-4-carbon-high、gemini-helium-high、gemini-4-hydrogen-high、` +
        `claude-opus-5-5-high、claude-sonnet-5-5-high、gemini-pro-orchestrator）。`,
    };
  }

  if (BLOCKED_SILENT_FALLBACK_SLUGS[lower]) {
    return {
      ok: false,
      error: `unsupported_model_effort: ${BLOCKED_SILENT_FALLBACK_SLUGS[lower]}`,
    };
  }

  const discoveredSet = new Set(discoveredIds.map((s) => s.toLowerCase()));
  if (KNOWN_IDS.has(lower) || discoveredSet.has(lower)) {
    return {
      ok: true,
      model: lower,
      normalized_from: original !== lower ? original : '',
      note: '',
    };
  }

  if (DIRECT_ALIASES[lower]) {
    const mapped = DIRECT_ALIASES[lower];
    return {
      ok: true,
      model: mapped,
      normalized_from: original,
      note: `已自动将 "${original}" 映射为官方模型编号 "${mapped}"`,
    };
  }

  const cleaned = lower
    .replace(/克劳德/g, ' claude ')
    .replace(/[()（）【】[\]]/g, ' ')
    .replace(/[_/]+/g, ' ')
    .replace(/-/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.includes('orchestrator')) {
    return {
      ok: true,
      model: 'gemini-pro-orchestrator',
      normalized_from: original,
      note: `已自动将 "${original}" 映射为官方模型编号 "gemini-pro-orchestrator"`,
    };
  }

  const tokens = cleaned.split(' ').filter(Boolean);
  const matchedFamily = Object.keys(FAMILY_RULES).find((fam) => tokens.includes(fam));
  if (matchedFamily) {
    const spec = FAMILY_RULES[matchedFamily];
    let effort = spec.defaultEffort;
    let sawExplicitEffort = false;

    for (const tok of tokens) {
      if (['gemini', 'claude', '4', '5', '5.5', 'thinking', matchedFamily].includes(tok)) continue;
      if (EFFORT_NORMALIZE[tok]) {
        effort = EFFORT_NORMALIZE[tok];
        sawExplicitEffort = true;
      }
    }

    if (!spec.efforts.includes(effort)) {
      return {
        ok: false,
        error:
          `unsupported_model_effort: ${spec.prefix} 仅支持 ${spec.efforts.join(' / ')} 档位` +
          `（不支持 "${effort}"，传错会被官方静默退回），请改传如 "${spec.prefix}-${spec.efforts[spec.efforts.length - 1]}"。`,
      };
    }

    const mapped = `${spec.prefix}-${effort}`;
    return {
      ok: true,
      model: mapped,
      normalized_from: original,
      note: sawExplicitEffort
        ? `已自动将 "${original}" 映射为官方模型编号 "${mapped}"`
        : `未指定思考深度，已为 "${original}" 选择默认档位 "${mapped}"`,
    };
  }

  if (/^(?:gemini|claude|gpt)-[a-z0-9][a-z0-9._-]{2,}$/.test(lower)) {
    return {
      ok: true,
      model: lower,
      normalized_from: original !== lower ? original : '',
      note: '按透传模式使用官方格式模型编号（若当前账号尚未开放该模型，Antigravity 可能会报错或回退）。',
    };
  }

  return {
    ok: false,
    error:
      `invalid_model: 无法识别模型 "${original}"。为避免 Antigravity 静默回退，已拦截本次调用。` +
      `请调用 list_models 查看具体官方模型名，如 gemini-4-neon-xhigh、gemini-4-carbon-high、` +
      `gemini-helium-high、gemini-4-hydrogen-high、claude-opus-5-5-high、claude-sonnet-5-5-high、gemini-pro-orchestrator。`,
  };
}

export function buildModelCatalog(appDataDir) {
  const discovered = discoverLocalTranscriptModels(appDataDir);
  const extraDiscovered = discovered.filter((id) => !KNOWN_IDS.has(id));
  return {
    default_create_model: DEFAULT_CREATE_MODEL,
    verified_models: VERIFIED_MODELS,
    auto_discovered_from_local_history: discovered,
    extra_discovered_models: extraDiscovered,
    usage_notes: [
      `新建对话（create_conversation）未指定模型时默认使用 ${DEFAULT_CREATE_MODEL}；给已有对话发消息（send_message）未指定模型时默认沿用对方原有模型不切换。`,
      '请直接指定具体官方模型名（不使用 pro / flash / flash_lite 等模糊档位别名）。',
      '支持 22 个实测具体模型（Gemini Neon/Carbon/Helium/Hydrogen、Claude Opus 5.5/Sonnet 5.5、Orchestrator）及常见界面名/简称（如 "Gemini Neon (XHigh)"、"Claude Opus 5.5 (High)"、"he high"、"sonnet high"、"orchestrator"）。',
      '未来上线新模型时无需手动改插件：直接传官方编号，或在 App 中用过一次后 list_models 会自动发现。',
    ],
  };
}
