'use strict';
const fs = require('node:fs');
const path = require('node:path');
const I18N = require('../web/i18n');
const Content = require('../web/shared/content-locale');
const { ROLES, BOARDS } = require('../src/engine/rules/roles');
const { RULE_META } = require('../src/engine/rules/rules');
const { STRATEGY_TEMPLATES } = require('../src/ai/agent/persona/strategies');
const Reference = require('../web/rulebook');
const Cast = require('../web/ai-cast');
const { ALL: NAMES } = require('../src/ai/agent/persona/names');
const { PERSONALITIES } = require('../src/ai/agent/persona/personalities');
const ROOT = path.join(__dirname, '..');

function webSources(dir = path.join(ROOT, 'web')) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const file = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'assets' ? [] : webSources(file);
    return /\.(html|js)$/.test(e.name) ? [{ name: path.relative(ROOT, file), text: fs.readFileSync(file, 'utf8') }] : [];
  });
}

function validateI18n(dict = I18N.DICT, files = webSources()) {
  const errors = [];
  const zh = dict['zh-CN'] || {};
  const en = dict['en-US'] || dict.en || {};
  const variables = text => [...new Set([...String(text).matchAll(/\{(\w+)\}/g)].map(m => m[1]))].sort().join(',');
  for (const key of new Set([...Object.keys(zh), ...Object.keys(en)])) {
    for (const [locale, table] of [['zh-CN', zh], ['en-US', en]]) {
      if (typeof table[key] !== 'string' || !table[key].trim() || table[key] === key) errors.push(`${locale}: invalid or missing ${key}`);
    }
    if (typeof en[key] === 'string' && /\p{Script=Han}/u.test(en[key])) errors.push(`en-US: Chinese text in ${key}`);
    if (typeof en[key] === 'string' && typeof zh[key] === 'string' && variables(en[key]) !== variables(zh[key])) errors.push(`parameter mismatch: ${key}`);
  }
  for (const file of files) {
    const keys = new Set([
      ...[...file.text.matchAll(/data-i18n(?:-html|-placeholder|-title|-aria|-alt)?=["']([^"']+)["']/g)].map(m => m[1]),
      ...[...file.text.matchAll(/\bI18N\.t\(\s*['"]([\w.-]+)['"]/g)].map(m => m[1]),
      // Fixed bind keys also need checking. Accept variables or a single-level DOM lookup as the first argument.
      ...[...file.text.matchAll(/\bI18N\.bind\(\s*(?:[^,()\r\n]|\([^()\r\n]*\))+?,\s*['"]([\w.-]+)['"](?!\s*\+)/g)].map(m => m[1]),
      // Mobile DOM helpers bind the key, rather than calling t() at the call site.
      ...[...file.text.matchAll(/\blb\(\s*['"][^'"]*['"]\s*,\s*['"]([\w.-]+)['"]/g)].map(m => m[1]),
      ...[...file.text.matchAll(/\bln\(\s*['"][^'"]*['"]\s*,\s*(?:null|['"][^'"]*['"])\s*,\s*['"]([\w.-]+)['"]/g)].map(m => m[1]),
    ]);
    for (const key of keys) {
      if (!Object.hasOwn(zh, key) || !Object.hasOwn(en, key)) errors.push(`${file.name}: missing literal key ${key}`);
    }
  }
  return errors;
}

function validateContentLocale(content = Content) {
  const errors = [];
  const check = (key, text) => { if (typeof text !== 'string' || !text.trim() || /\p{Script=Han}/u.test(text)) errors.push(`content en-US: invalid ${key}`); };
  for (const id of Object.keys(ROLES)) {
    check(`role.${id}`, content.ROLES_EN[id]);
    check(`role.${id}.short`, content.ROLE_COPY_EN?.[id]?.[0]);
    check(`role.${id}.description`, content.ROLE_COPY_EN?.[id]?.[1]);
    for (const field of content.ROLE_COPY_EN?.[id] || []) if (/unavailable|untranslated|not available|\bTODO\b/i.test(field)) errors.push(`content en-US: placeholder role.${id}`);
    for (const strategy of STRATEGY_TEMPLATES[id] || []) {
      check(`strategy.${strategy.id}.name`, content.STRATEGIES_EN?.[strategy.id]?.[0]);
      check(`strategy.${strategy.id}.text`, content.STRATEGIES_EN?.[strategy.id]?.[1]);
    }
  }
  for (const id of [...Object.keys(BOARDS), 'custom']) {
    check(`board.${id}.name`, content.BOARDS_EN[id]?.[0]); check(`board.${id}.desc`, content.BOARDS_EN[id]?.[1]);
  }
  for (const m of RULE_META) {
    check(`rule.${m.key}.label`, content.RULES_EN[m.key]?.[0]); check(`rule.${m.key}.desc`, content.RULES_EN[m.key]?.[1]);
    for (const option of m.options || []) check(`rule.${m.key}.option.${option.value}`, content.RULES_EN[m.key]?.[2]?.[String(option.value)]);
  }
  for (const id of ['setup', 'night', 'dawn', 'sheriff', 'speech', 'vote', 'pk', 'over']) check(`phase.${id}`, content.PHASES_EN[id]);
  return errors;
}

function validateReferenceLocale(reference = Reference) {
  const errors = [];
  const check = (key, value) => {
    if (typeof value !== 'string' || !value.trim() || /\p{Script=Han}/u.test(value) || /untranslated|translation unavailable|\bTODO\b/i.test(value)) errors.push(`reference en-US: invalid ${key}`);
  };
  const zh = reference.SECTIONS, en = reference.SECTIONS_EN || [];
  if (en.length !== zh.length) errors.push('reference: chapter count mismatch');
  zh.forEach((chapter, i) => {
    const translated = en[i];
    if (translated?.id !== chapter.id) errors.push(`reference: chapter ID mismatch ${chapter.id}`);
    check(chapter.id + '.title', translated?.title);
    if (translated?.blocks?.length !== chapter.blocks.length) errors.push(`reference: block count mismatch ${chapter.id}`);
    chapter.blocks.forEach((block, j) => {
      const next = translated?.blocks?.[j], key = `${chapter.id}.${j}`;
      if (next?.t !== block.t) errors.push(`reference: block type mismatch ${key}`);
      if (block.text != null) check(key, next?.text);
      for (const field of ['items', 'head']) if (block[field]) {
        if (next?.[field]?.length !== block[field].length) errors.push(`reference: ${field} count mismatch ${key}`);
        block[field].forEach((_, n) => check(`${key}.${field}.${n}`, next?.[field]?.[n]));
      }
      if (block.rows) {
        if (next?.rows?.length !== block.rows.length) errors.push(`reference: row count mismatch ${key}`);
        block.rows.forEach((row, r) => {
          if (next?.rows?.[r]?.length !== row.length) errors.push(`reference: cell count mismatch ${key}.${r}`);
          row.forEach((_, c) => check(`${key}.${r}.${c}`, next?.rows?.[r]?.[c]));
        });
      }
    });
  });
  for (const [key, copy] of Object.entries(reference.COPY)) check('copy.' + key, copy[1]);
  return errors;
}

function validateCastLocale(cast = Cast, names = NAMES, personalities = PERSONALITIES) {
  const errors = [], englishNames = [];
  const check = (key, value) => {
    if (typeof value !== 'string' || !value.trim() || /\p{Script=Han}/u.test(value) || /untranslated|translation unavailable|\bTODO\b/i.test(value)) errors.push(`cast en-US: invalid ${key}`);
  };
  for (const profile of cast.PORTRAITS) {
    const copy = cast.ENGLISH?.[profile.id];
    for (const field of ['name', 'caption', 'personaName', 'personaTag', 'style']) check(`${profile.id}.${field}`, copy?.[field]);
    if (copy?.style?.length < 80) errors.push(`cast en-US: incomplete style ${profile.id}`);
    if (copy?.aliases?.length !== profile.aliases.length) errors.push(`cast: alias count mismatch ${profile.id}`);
    (copy?.aliases || []).forEach((name, index) => check(`${profile.id}.alias.${index}`, name));
    englishNames.push(copy?.name, ...(copy?.aliases || []));
    if (!personalities.some(p => p.id === profile.persona)) errors.push(`cast: unknown persona ${profile.persona}`);
  }
  if (Object.keys(cast.ENGLISH || {}).sort().join(',') !== cast.PORTRAITS.map(p => p.id).sort().join(',')) errors.push('cast: portrait translation IDs mismatch');
  const otherNames = names.filter(name => !cast.NAMES.includes(name));
  if (Object.keys(cast.OTHER_NAMES_EN || {}).sort().join('\n') !== otherNames.slice().sort().join('\n')) errors.push('cast: built-in name translations mismatch');
  for (const name of otherNames) { const translated = cast.OTHER_NAMES_EN?.[name]; check(`name.${name}`, translated); englishNames.push(translated); }
  if (englishNames.length !== names.length || new Set(englishNames).size !== names.length) errors.push('cast: translated names must be complete and unique');
  if (englishNames.some(name => typeof name !== 'string' || name.length > 20)) errors.push('cast: translated name exceeds saved name limit');
  for (const [key, copy] of Object.entries(cast.COPY || {})) check(`copy.${key}`, copy[1]);
  return errors;
}

if (require.main === module) {
  const errors = [...validateI18n(), ...validateContentLocale(), ...validateReferenceLocale(), ...validateCastLocale()];
  if (errors.length) { process.stderr.write(errors.join('\n') + '\n'); process.exitCode = 1; }
  else process.stdout.write(`语言词典门禁通过：${Object.keys(I18N.DICT['zh-CN']).length} 个双语键，静态标记/字面量、参数与英文汉字检查通过。\n内容层：${Object.keys(ROLES).length} 个角色名称/摘要/长文、${Object.values(STRATEGY_TEMPLATES).flat().length} 个战术、${Object.keys(BOARDS).length} 个预设、${RULE_META.length} 项规则及其选项、8章规则书结构与英文完整。\n来客：${Cast.PORTRAITS.length} 位人物全文、${Cast.NAMES_EN.length} 个具名昵称、${NAMES.length} 个内置昵称完整且唯一。\n范围：内容完整性，不代替动态页面与旧内容的英文体验验收或翻译语义审校。\n`);
}
module.exports = { validateI18n, validateContentLocale, validateReferenceLocale, validateCastLocale };
