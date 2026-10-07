/**
 * index.js — 类型化决策与影子实验模块导出入口 (EXP01)
 */
'use strict';

const evidenceRanker = require('./evidence-ranker');
const candidateSelector = require('./candidate-selector');
const budgetEscalator = require('./budget-escalator');
const shadowAdapter = require('./shadow-adapter');

module.exports = {
  ...evidenceRanker,
  ...candidateSelector,
  ...budgetEscalator,
  ...shadowAdapter,
  evidenceRanker,
  candidateSelector,
  budgetEscalator,
  shadowAdapter,
};
