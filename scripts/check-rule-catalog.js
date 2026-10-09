#!/usr/bin/env node
'use strict';
const catalog = require('../content/rules/catalog.json');
const sources = require('../content/rules/sources.json');
const { ROLES, BOARDS } = require('../src/engine/rules/roles');

const ROLE_STATUS = new Set(['catalogued', 'implemented_partial', 'additional_identity', 'announced', 'event_variant', 'preview_only']);
const BOARD_STATUS = new Set(['verified_composition', 'pending_composition']);
const SOURCE_HOSTS = new Set(['langrensha.com', 'www.langrensha.com', 'langrensha.res.netease.com']);
const signature = obj => JSON.stringify(Object.entries(obj || {}).sort(([a], [b]) => a.localeCompare(b)));

function validateCatalog(data = catalog, evidence = sources, engineRoles = ROLES, engineBoards = BOARDS) {
  const errors = [];
  const sourceIds = new Set();
  if (data.schemaVersion !== 1 || evidence.schemaVersion !== 1) errors.push('不支持的目录 schemaVersion');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data.checkedAt) || data.checkedAt !== evidence.checkedAt) errors.push('目录与来源核查日期不一致');
  for (const source of evidence.sources) {
    if (sourceIds.has(source.id)) errors.push(`来源 ID 重复：${source.id}`);
    sourceIds.add(source.id);
    let validUrl = false;
    try { const u = new URL(source.url); validUrl = u.protocol === 'https:' && SOURCE_HOSTS.has(u.hostname); } catch (_) { /* report below */ }
    if (!validUrl || !source.title || !source.scope) errors.push(`来源范围或官方 URL 无效：${source.id}`);
  }
  const checkSources = (entry, allowEmpty = false) => {
    if (!Array.isArray(entry.sourceIds) || (!allowEmpty && !entry.sourceIds.length)) errors.push(`缺少来源：${entry.id}`);
    for (const id of entry.sourceIds || []) if (!sourceIds.has(id)) errors.push(`未登记来源：${entry.id}/${id}`);
  };
  const roleIds = new Set();
  const implemented = new Set();
  for (const role of data.roles) {
    if (roleIds.has(role.id)) errors.push(`身份 ID 重复：${role.id}`);
    roleIds.add(role.id);
    checkSources(role);
    if (!role.nameZh || !ROLE_STATUS.has(role.status)) errors.push(`身份状态无效：${role.id}`);
    if (role.engineId) {
      const actual = engineRoles[role.engineId];
      if (implemented.has(role.engineId)) errors.push(`重复引擎身份：${role.engineId}`);
      implemented.add(role.engineId);
      if (!actual || ![role.nameZh, ...(role.aliasesZh || [])].includes(actual.name)) errors.push(`引擎身份名称未对应：${role.id}`);
      if (role.status !== 'implemented_partial') errors.push(`身份实现范围虚标：${role.id}`);
    } else if (role.status === 'implemented_partial') errors.push(`缺少已实现身份映射：${role.id}`);
  }
  for (const id of Object.keys(engineRoles)) if (!implemented.has(id)) errors.push(`引擎身份未登记：${id}`);
  const sheriff = data.roles.find(r => r.id === 'sheriff');
  if (!sheriff || sheriff.dealable !== false || sheriff.engineId) errors.push('警长必须是附加身份，不可加入发牌角色');
  const boardIds = new Map();
  for (const board of data.boards) {
    if (boardIds.has(board.id)) errors.push(`板型 ID 重复：${board.id}`);
    boardIds.set(board.id, board);
    checkSources(board);
    if (!board.nameZh || !BOARD_STATUS.has(board.status)) errors.push(`板型状态无效：${board.id}`);
    if (board.status === 'verified_composition' && (!board.roles || !Number.isInteger(board.seatCount))) errors.push(`虚标已核验组成：${board.id}`);
    if (board.status === 'pending_composition' && board.roles) errors.push(`待核板型不得伪填组成：${board.id}`);
    if (board.roles) {
      for (const [id, count] of Object.entries(board.roles)) {
        if (!roleIds.has(id) || id === 'sheriff' || !Number.isInteger(count) || count <= 0) errors.push(`组成角色或数量无效：${board.id}/${id}`);
      }
      if (Object.values(board.roles).reduce((a, b) => a + b, 0) !== board.seatCount) errors.push(`人数与组成不符：${board.id}`);
    }
  }
  for (const [id, board] of Object.entries(engineBoards)) {
    const mapping = data.engineBoards[id];
    if (!mapping) { errors.push(`可玩板型未登记：${id}`); continue; }
    const official = boardIds.get(mapping.catalogId);
    if (mapping.catalogId && !official) errors.push(`未知板型映射：${id}`);
    if (mapping.evidenceStatus === 'verified_composition') {
      if (!official || official.status !== 'verified_composition' || signature(official.roles) !== signature(board.roles)) errors.push(`官方组成与可玩配置漂移：${id}`);
    } else if (mapping.evidenceStatus !== 'project_variant') errors.push(`可玩板型范围无效：${id}`);
    if (!mapping.labelZh) errors.push(`可玩板型缺少范围标签：${id}`);
  }
  for (const id of Object.keys(data.engineBoards)) if (!engineBoards[id]) errors.push(`不存在的可玩板型映射：${id}`);
  for (const dispute of data.disputes) {
    checkSources(dispute, dispute.status.startsWith('pending_') || dispute.status === 'in_progress');
    if (!dispute.summaryZh) errors.push(`争议缺少说明：${dispute.id}`);
  }
  return errors;
}

if (require.main === module) {
  const errors = validateCatalog();
  if (errors.length) {
    for (const e of errors) console.error('✗ ' + e);
    process.exitCode = 1;
  } else {
    console.log(`规则来源门禁通过：${catalog.roles.length - 1} 个可证身份名称 + 警长，${catalog.boards.length} 个资料板型，${Object.keys(BOARDS).length} 个可玩项目预设，${catalog.disputes.length} 个争议条目。`);
    console.log('范围：部分公开资料兼容；未实现身份/待核板型未加入开局选项。');
  }
}

module.exports = { validateCatalog };
