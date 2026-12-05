const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const code = ts.transpileModule(fs.readFileSync('lib/page-scroll-lock.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
function fixture(width = 980) {
    const body = { style: { overflow: 'auto', paddingRight: '8px' } };
    const root = { clientWidth: width, style: { overflow: 'scroll' } };
    const context = { exports: {}, document: { body, documentElement: root }, window: { innerWidth: 1000 }, getComputedStyle: () => ({ paddingRight: '8px' }) };
    vm.runInNewContext(code, context);
    return { body, root, lock: context.exports.lockPageScroll };
}
test('overlapping artist pages keep the background locked until the last one closes', () => {
    const { body, root, lock } = fixture();
    const first = lock(), second = lock();
    assert.equal(body.style.paddingRight, '28px');
    first(); first();
    assert.equal(root.style.overflow, 'hidden');
    assert.equal(body.style.overflow, 'hidden');
    second();
    assert.deepEqual(body.style, { overflow: 'auto', paddingRight: '8px' });
    assert.equal(root.style.overflow, 'scroll');
});
test('reopening and StrictMode cleanup preserve the original styles without padding drift', () => {
    const { body, root, lock } = fixture();
    for (let i = 0; i < 3; i++) {
        const release = lock();
        assert.equal(body.style.paddingRight, '28px');
        release();
        assert.equal(body.style.paddingRight, '8px');
        assert.equal(root.style.overflow, 'scroll');
    }
});
test('overlay scrollbars add no artificial gutter', () => {
    const { body, lock } = fixture(1000);
    const release = lock();
    assert.equal(body.style.paddingRight, '8px');
    release();
});
