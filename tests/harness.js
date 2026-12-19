// Tiny test harness for headless Chrome. Each page calls test(...) then runTests().
(function () {
  'use strict';
  const tests = [];
  window.test = (name, fn) => tests.push({ name, fn });
  window.assert = (cond, msg) => {
    if (!cond) throw new Error(msg || 'assertion failed');
  };
  window.assertEqual = (actual, expected, msg) => {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a !== e) throw new Error(`${msg ? msg + ': ' : ''}expected ${e}, got ${a}`);
  };
  window.tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
  window.runTests = async () => {
    const out = [];
    let failed = 0;
    for (const t of tests) {
      try {
        await t.fn();
        out.push(`PASS: ${t.name}`);
      } catch (err) {
        failed++;
        out.push(`FAIL: ${t.name}: ${err && err.message ? err.message : err}`);
      }
    }
    out.push(failed ? `RESULT: FAIL ${failed}/${tests.length}` : `RESULT: PASS ${tests.length}`);
    const pre = document.createElement('pre');
    pre.id = 'results';
    pre.textContent = '\n' + out.join('\n') + '\n';
    (document.body || document.documentElement).append(pre);
  };
  window.addEventListener('error', (e) => {
    const pre = document.createElement('pre');
    pre.textContent = `\nFAIL: uncaught error: ${e.message} (${e.filename}:${e.lineno})\n`;
    (document.body || document.documentElement).append(pre);
  });
})();
