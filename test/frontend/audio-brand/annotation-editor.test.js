'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

// 执行真实编辑函数，只替换 DOM 容器；用于捕获“正文未进入 dirty 判断”一类闭包错误。
// 这不是浏览器 E2E；布局、遮罩命中和焦点另行用真实浏览器复验。
function editor(mobile) {
  if (mobile) {
    const fixture = require('../../helpers/helpers-mobile-notes').mobileNotes({ save: async () => false });
    fixture.open(2); return fixture;
  }
  const fixture = require('../../helpers/helpers-desktop-notes').desktopNotes();
  fixture.open(2); return fixture;
}

for (const mobile of [false, true]) {
  for (const field of ['textarea', 'input']) {
    test(`${mobile ? '手机' : '桌面'}笔记：只编辑${field === 'textarea' ? '正文' : '依据序号'}，取消/遮罩守卫必须保留草稿`, () => {
      const { nodes, result } = editor(mobile);
      const input = nodes.find((n) => n.tag === field);
      input.value = field === 'textarea' ? '未保存的纯正文' : '12';
      assert.equal(typeof input.handlers.input, 'function');
      input.handlers.input();
      nodes.find((n) => n.tag === 'button' && n.html === (mobile ? '取消' : '关闭')).click();
      assert.equal(result.confirms, 1);
      assert.equal(result.closed, 0);
      if (mobile) assert.equal(result.options.vetoClose(), true);
      else result.options.onDismiss();
      assert.equal(result.confirms, 2);
      assert.equal(result.closed, 0);
      // 自称角色池含本人唯一身份 seer，但不列不在板子里的 witch。
      assert.deepEqual(nodes.filter((n) => n.tag === 'option').map((n) => n.value), ['', 'wolf', 'seer']);
    });
  }
  test(`${mobile ? '手机' : '桌面'}笔记：保存失败保持编辑器打开`, async () => {
    const { nodes, result } = editor(mobile);
    const save = nodes.find((n) => n.tag === 'button' && n.html === '保存笔记');
    await save.click();
    assert.equal(result.closed, 0);
    assert.equal(save.disabled, false);
  });
}
