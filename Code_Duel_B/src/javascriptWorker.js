// No host functions, modules, network, or filesystem are exposed to QuickJS.
const { parentPort, workerData } = require('node:worker_threads');
const { getQuickJS, shouldInterruptAfterDeadline } = require('quickjs-emscripten');

async function run() {
  const engine = await getQuickJS();
  const outputs = [];
  for (const input of workerData.inputs) {
    const vm = engine.newContext();
    const start = Date.now();
    vm.runtime.setMemoryLimit(32 * 1024 * 1024);
    vm.runtime.setMaxStackSize(512 * 1024);
    vm.runtime.setInterruptHandler(shouldInterruptAfterDeadline(start + 1500));
    try {
      const result = vm.evalCode(workerData.code + '\n;String(solution(' + JSON.stringify(input) + ')).slice(0,8192)');
      const ms = Date.now() - start;
      if (result.error) {
        result.error.dispose();
        outputs.push({status:ms >= 1500 ? 124 : 1, output:'', ms});
      } else {
        const output = vm.typeof(result.value) === 'string' ? vm.getString(result.value) : '';
        result.value.dispose();
        outputs.push({status:0,output,ms});
      }
    } finally { vm.dispose(); }
  }
  parentPort.postMessage({outputs});
}
run().catch(() => parentPort.postMessage({compileError:'JavaScript execution failed.'}));
