const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const ts=require('typescript');

test('email status endpoint rejects anonymous users and cross-account lookups before accessing the user database',async()=>{
 let caller=null,lookups=0;
 const context={exports:{},URL,fetch:async()=>{lookups++;throw Error('Unexpected lookup')},require:id=>{
  if(id.includes('auth/supabase'))return {authenticateRequest:async()=>caller};
  if(id==='jose')return {createRemoteJWKSet:()=>()=>{throw Error('Unexpected external auth lookup')}};
  if(id.includes('db/client'))return {findDbUserByEmail:()=>{lookups++;throw Error('Unexpected database lookup')}};
  return {};
 }};
 vm.runInNewContext(ts.transpileModule(fs.readFileSync('server/src/routes/auth.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText,context);
 let handler;await context.exports.authRoutes({register:async()=>{},get:()=>{},patch:()=>{},post:(url,fn)=>{if(url==='/auth/check-migrated')handler=fn}});
 async function request(email){let status;const reply={code(n){status=n;return this},send(){return status}};await handler({headers:{},body:{email}},reply);return status}
 assert.equal(await request('known@example.test'),401);
 assert.equal(await request('unknown@example.test'),401);
 caller={uid:'one',email:'one@example.test'};
 assert.equal(await request('two@example.test'),403);
 assert.equal(lookups,0);
});
