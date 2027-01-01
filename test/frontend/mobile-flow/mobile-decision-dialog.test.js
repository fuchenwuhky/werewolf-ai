'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {mobileNotes,impl}=require('../../helpers/helpers-mobile-notes');
const css=fs.readFileSync(require('node:path').join(__dirname, '..', '..', '..', 'web', 'm', 'm.css'),'utf8');
function fixture(){
  const f=mobileNotes({locale:'en-US'});let endings=0;
  f.scope.terminateGame=confirmed=>{assert.equal(confirmed,true);endings++;};
  for(const name of ['makeDecisionPromptM','askTerminate'])if(implAvailable(name))vm.runInContext(impl(name),f.scope);
  return {...f,get endings(){return endings;},click(key){
    const descendants=node=>[node,...node.children.flatMap(descendants)];
    descendants(f.result.modal).find(n=>n.attrs['data-i18n']===key).click();
  }};
}
function implAvailable(name){try{impl(name);return true;}catch(_){return false;}}
test('ending uses a semantic decision shell and shared SVG title without a nested fixed modal',()=>{
  const f=fixture();f.scope.askTerminate();
  assert.equal(f.result.modal.cls,'m-decision-prompt');
  const title=f.label('game.terminate');assert.equal(title.getAttribute('data-ww-icon'),'end');
  const parts=f.result.modal.children;assert.deepEqual(parts.map(n=>n.cls),['m-decision-head','m-decision-body','btnrow m-decision-actions']);
  assert.equal(f.result.modal.getAttribute('data-tone'),'danger');
  assert.equal(f.nodes.filter(n=>n.cls==='modal').length,0);
});
test('cancelling an end does not submit; explicit confirmation is the only end action',()=>{
  const f=fixture();f.scope.askTerminate();f.click('common.cancel');assert.equal(f.endings,0);assert.equal(f.result.modalClosed,true);
  f.scope.askTerminate();f.click('game.confirmEnd');assert.equal(f.endings,1);
});
test('end action is after cancel in reading/tab order and guards repeat activation',()=>{
  const f=fixture();f.scope.askTerminate();const actions=f.result.modal.children.at(-1);
  assert.equal(actions.children[0].attrs['data-i18n'],'common.cancel');
  const yes=f.label('game.confirmEnd');yes.click();yes.click();assert.equal(f.endings,1);
});
test('decision dialogs bound the viewport with a scrolling body and nonshrinking padded actions',()=>{
  assert.match(css,/#m-modal \.modal:has\(\.m-decision-prompt\)/);
  assert.match(css,/\.m-decision-body\s*\{[^}]*min-height:\s*0[^}]*overflow-y:\s*auto/s);
  assert.match(css,/\.m-decision-actions\s*\{[^}]*flex:\s*none[^}]*padding:/s);
  assert.match(css,/\.m-decision-actions\s*>\s*\.btn\s*\{[^}]*min-height:\s*52px/s);
  assert.match(css,/@media\s*\(max-width:\s*360px\)\s*\{[^}]*\.m-decision-actions[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
  assert.match(css,/#m-modal \.m-decision-actions > \.btn\s*\{[^}]*min-height:\s*52px/s,'must outrank the legacy #m-modal .btn 48px rule');
  assert.match(css,/#m-modal \.modal > \.m-menu-actions\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/s);
  assert.match(css,/#m-modal \.m-menu-actions > \.m-menu-close\s*\{[^}]*grid-column:\s*1 \/ -1/s);
  assert.match(css,/#m-modal \.m-decision-actions\s*\{[^}]*align-items:\s*stretch/s,'two-line translations must not leave adjacent buttons at different heights');
  assert.match(css,/#m-modal \.modal > \.m-menu-actions\s*\{[^}]*align-items:\s*stretch/s);
});

test('ISS-C05-03：手机女巫禁自救时解药键禁用并标注原因，救他人/允许自救时点击提交救药（F3 接线断言）', () => {
  const f = mobileNotes({ locale: 'en-US' }), s = f.scope, submissions = [];
  s.WWIcons = { mount() {}, labelMarkup: (id, text) => `<svg data-ww-icon="${id}"></svg>${text}` };
  s.TASK_LABEL = {};
  s.TARGET_TASKS = {};
  s.getGameViewSync = () => ({ capture: () => ({ epoch: 1 }) });
  s.submitSimple = payload => { submissions.push(payload); };
  s.hint = () => {};
  for (const name of ['icoLabel', 'keyEl', 'freezePending', 'buildActionUI']) vm.runInContext(impl(name), s);
  s.state.view.me = { seat: 1 };
  const text = n => [n.html, ...n.children.map(text)].join(' ');
  const run = extra => {
    const keys = s.el('div'), dlg = s.el('div');
    s.buildActionUI({ me: { seat: 1 }, observation: { epoch: 1 }, players: [] }, { task: 'witch', pendingId: 'p-witch', extra }, keys, dlg);
    return keys;
  };
  const forbidden = run({ canAntidote: true, canPoison: false, killTarget: 1, selfSaveAllowed: false });
  const blocked = forbidden.children[0];
  assert.equal(blocked.disabled, true, '禁自救时解药键必须禁用');
  assert.equal(blocked.handlers.click, undefined, '禁自救时不得挂提交救药回调');
  assert.match(text(blocked), /Self-save is not allowed in this match/, '必须标注禁自救原因');
  assert.equal(forbidden.children.some(n => n.classList.contains('on') && /antidote/.test(n.html)), false, '不得渲染可用自救键');
  for (const extra of [{ canAntidote: true, canPoison: false, killTarget: 2, selfSaveAllowed: false }, { canAntidote: true, canPoison: false, killTarget: 1, selfSaveAllowed: true }]) {
    submissions.length = 0;
    const keys = run(extra), antidote = keys.children.find(n => /antidote/.test(n.html));
    assert.ok(antidote && !antidote.disabled, '救他人或规则允许自救时解药键可用');
    antidote.click();
    assert.deepEqual(JSON.parse(JSON.stringify(submissions)), [{ antidote: true, poison: 0 }]);
  }
});
