import { Sandbox } from '@vercel/sandbox';
import { timingSafeEqual } from 'node:crypto';

export const config = { maxDuration: 60 };

const languages = {
  python: ['main.py', 'python3 -m py_compile main.py', 'python3 -I main.py'],
  c: ['main.c', 'gcc -std=c17 main.c -lm -o solution', './solution'],
  cpp: ['main.cpp', 'g++ -std=c++17 main.cpp -o solution', './solution'],
  java: ['Solution.java', 'javac -J-Xmx256m Solution.java', 'java -Xmx128m Solution'],
};

// Only fixed commands enter the shell. User source and stdin are separate files.
// Run as an unprivileged user with an empty environment inside the disposable VM.
async function execute(vm, command, seconds, input) {
  const script = [
    'cd /tmp/duel || exit 1',
    'ulimit -c 0 -f 64 -n 128 -u 96',
    'exec timeout -k 1s ' + seconds + 's runuser -u nobody -- env -i PATH=/usr/bin:/bin HOME=/tmp ' +
      command + ' < ' + input + ' > /root/out 2> /root/err',
  ].join('\n');
  const result = await vm.runCommand({ sudo: true, cmd: 'bash', args: ['-c', script] });
  const log = await vm.runCommand({ sudo: true, cmd: 'head', args: ['-c','8192', result.exitCode ? '/root/err' : '/root/out'] });
  return { status: result.exitCode, output: await log.stdout() };
}

export default async function handler(req, res) {
  const expected = process.env.JUDGE_SECRET;
  const token = Buffer.from(req.headers.authorization || '');
  const key = Buffer.from('Bearer ' + expected);
  if (!expected || token.length !== key.length || !timingSafeEqual(token, key))
    return res.status(403).json({ message: 'Forbidden' });
  if (req.method !== 'POST') return res.status(405).end();
  const { language, code, inputs } = req.body || {};
  if (!Object.hasOwn(languages, language) || typeof code !== 'string' || code.length > 50000 ||
      !Array.isArray(inputs) || !inputs.length || inputs.length > 12 ||
      inputs.some(x => typeof x !== 'string' || x.length > 1000000))
    return res.status(400).json({ message: 'Invalid submission' });

  let vm;
  try {
    const snapshotId = process.env.JUDGE_SNAPSHOT;
    if (!snapshotId && language !== 'python') return res.status(503).json({ message: 'Toolchain unavailable' });
    vm = await Sandbox.create({
      persistent: false, networkPolicy: 'deny-all', timeout: 45000,
      ...(language === 'python' ? {} : { source: { type: 'snapshot', snapshotId } }),
    });
    const [filename, compile, run] = languages[language];
    await vm.writeFiles([{path: '/tmp/source', content: Buffer.from(code)}]);
    const setup = await vm.runCommand({sudo:true,cmd:'bash',args:['-c',
      'mkdir /tmp/duel && mv /tmp/source /tmp/duel/' + filename + ' && chown -R nobody /tmp/duel']});
    if (setup.exitCode) throw Error('Setup failed');
    const built = await execute(vm, compile, 10, '/dev/null');
    if (built.status) return res.json({ compileError: built.output || 'Compilation failed or timed out.' });
    const outputs = [];
    for (const input of inputs) {
      await vm.writeFiles([{path:'/tmp/stdin',content:Buffer.from(input)}]);
      const start = Date.now();
      const result = await execute(vm, run, 2, '/tmp/stdin');
      outputs.push({ ...result, ms: Date.now() - start });
    }
    return res.json({ outputs });
  } catch (error) {
    console.error('Sandbox failed', error.name, error.status || '');
    return res.status(503).json({ message: 'Sandbox unavailable' });
  } finally {
    await vm?.stop().catch(() => {});
  }
}
