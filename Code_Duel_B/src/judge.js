const { Worker } = require('node:worker_threads');
const { db } = require('./config/firebase');
const { authenticateToken } = require('./middlewares/auth');
const router = require('express').Router();
const active = new Set();
const attempts = new Map();
const languages = new Set(['javascript','c','cpp','java','python']);
const fail = (message,status=400) => Object.assign(new Error(message),{status});

function javascript(code, inputs) {
  return new Promise((resolve,reject) => {
    const worker = new Worker(require.resolve('./javascriptWorker'), {
      workerData:{code,inputs}, env:{}, resourceLimits:{maxOldGenerationSizeMb:64}
    });
    const timer = setTimeout(() => {
      resolve({outputs:inputs.map(() => ({status:124,output:'',ms:2000}))});
      worker.terminate();
    }, 500 + 2000 * inputs.length);
    worker.once('message',resolve);
    worker.once('error',reject);
    worker.once('exit',() => { clearTimeout(timer); reject(fail('Execution stopped',503)); });
  });
}

async function execute(language,code,inputs) {
  if (language === 'javascript') return javascript(code,inputs);
  const secret = process.env.JUDGE_SECRET;
  if (!secret) throw fail('Use JavaScript while the other runtimes are offline.',503);
  const response = await fetch('https://codeduel-abhay145.vercel.app/api/judge',{
    method:'POST', signal:AbortSignal.timeout(55000), redirect:'error',
    headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json'},
    body:JSON.stringify({language,code,inputs}),
  });
  if (!response.ok) throw fail('Compiler unavailable. Try JavaScript.',503);
  return response.json();
}

async function judge(uid, {code,language,problemId,customInput}, hidden) {
  if (!languages.has(language) || typeof code !== 'string' || !code.trim() || code.length>50000 ||
      typeof problemId !== 'string' || !problemId || problemId.includes('/')) throw fail('Invalid submission');
  const custom = !hidden && customInput !== undefined;
  if (custom && (typeof customInput !== 'string' || customInput.length>50000)) throw fail('Invalid input');
  const now = Date.now();
  for (const [id,entry] of attempts) if (entry.until < now) attempts.delete(id);
  const entry = attempts.get(uid) || {count:0,until:now+60000};
  if (active.has(uid) || active.size>=4 || entry.count>=10) throw fail('Please wait before running again.',429);
  entry.count++;
  attempts.set(uid,entry);
  active.add(uid);
  try {
    const problem = (await db.collection('problem_testcases').doc(problemId).get()).data();
    const cases = custom ? [{input:customInput}] : problem?.[hidden?'hiddenTestCases':'sampleTestCases'];
    if (!problem || !cases?.length || cases.length>12) throw fail('Problem cases unavailable.');
    const total = cases.length;
    const inputs = cases.map(c=>String(c.input).replace(/\\n/g,'\n'));
    const {outputs,compileError} = await execute(language,code,inputs);
    if (compileError) return {compileError,verdict:'Compile Error',success:false,passed:0,total};
    if (outputs?.length!==total) throw fail('Incomplete compiler response',503);
    const normalize = value => String(value).trim().replace(/\r\n/g,'\n');
    const results = outputs.map(({status,output,ms},i)=>{
      const expected = custom ? '' : String(cases[i].output);
      const passed = status===0 && (custom || normalize(output)===normalize(expected));
      const verdict = status===124 ? 'Time Limit Exceeded' : status ? 'Runtime Error' : passed ? 'Accepted' : 'Wrong Answer';
      return {index:i+1,passed,verdict,got:output,expected,input:inputs[i],isCustom:custom,executionTime:ms,time:ms+' ms'};
    });
    const passed = results.filter(r=>r.passed).length;
    const verdict = results.find(r=>!r.passed)?.verdict || (hidden?'Accepted':custom?'Success':'All Samples Passed');
    return {success:passed===total,passed,total,verdict,...(hidden?{}:{results})};
  } finally { active.delete(uid); }
}

for (const path of ['/run','/submit']) {
  router.post(path,authenticateToken,async(req,res)=>{
    try {
      const result = await judge(req.user.uid,req.body||{},path==='/submit');
      res.json(result);
    } catch(err) {
      res.status(err.status||503).json({message:err.status?err.message:'Execution unavailable. Try again.'});
    }
  });
}
module.exports = { judge,router };
