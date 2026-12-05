const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const ts=require('../node_modules/typescript');
function compile(file,requireFn=require){const context={exports:{},require:requireFn,process,Buffer};vm.runInNewContext(ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText,context);return context.exports}
const {signLocalCloudRequest,hasLocalCloudAccess}=compile('server/src/lib/local-cloud-access.ts');
const secret='test-only-local-cloud-key-1234567890';
function request(){const timestamp=String(Math.floor(Date.now()/1000));const req={method:'POST',url:'/v2/downloads',headers:{authorization:'Bearer fixture','x-arcod-local-cloud-time':timestamp},body:{albumId:''}};req.headers['x-arcod-local-cloud-signature']=signLocalCloudRequest(secret,req.method,req.url,timestamp,req.headers.authorization,req.body);return req}
test('local cloud signature binds body, auth, endpoint and time; public requests fail closed',()=>{
 const req=request();assert.equal(hasLocalCloudAccess(req,secret),true);
 for(const bad of [{...req,body:{albumId:'different'}},{...req,method:'GET'},{...req,url:'/v2/downloads/local'},{...req,headers:{...req.headers,authorization:'Bearer someone-else'}},{...req,headers:{authorization:'Bearer fixture'}},{...req,headers:{...req.headers,'x-arcod-local-cloud-signature':'invalid'}}]) assert.equal(hasLocalCloudAccess(bad,secret),false);
 assert.equal(hasLocalCloudAccess(req,''),false);assert.equal(hasLocalCloudAccess(req,secret,Date.now()+61000),false);
});
test('real download route keeps public Cloud disabled and retains user authentication',async()=>{
 const previous=process.env.CLOUD_DOWNLOADS_DISABLED;process.env.CLOUD_DOWNLOADS_DISABLED='true';
 let authenticated=true,localPolicy={enabled:false,message:'Use Local mode'};
 const deps={'../lib/local-cloud-access.js':{hasLocalCloudAccess:req=>hasLocalCloudAccess(req,secret)},'../lib/local-mode-policy.js':{getLocalPolicy:()=>localPolicy},'../auth/supabase.js':{authenticateRequest:async()=>authenticated?{uid:'fixture',email:'fixture@example.test',emailVerified:true}:null},'./admin.js':{isMaintenanceMode:()=>false},'../db/client.js':{isUserBlocked:()=>({blocked:false}),checkUserRateLimit:()=>({limited:false})},'../services/antibot.js':{getClientIP:()=>'',checkAuthUserRateLimit:()=>({allowed:true})}};
 const routes=compile('server/src/routes/downloads.ts',id=>deps[id]||{});
 let handler;const fake=new Proxy({post:(path,fn)=>{if(path==='/v2/downloads')handler=fn}},{get:(o,k)=>o[k]||(()=>{})});
 try{await routes.downloadRoutes(fake);async function status(req){let result;const reply={code(code){result=code;return this},send(){return result},header(){return this}};await handler(req,reply);return result}
 assert.equal(await status(request()),400); // Passed gate, stopped at invalid album before creating a job.
 const unsigned=request();delete unsigned.headers['x-arcod-local-cloud-signature'];assert.equal(await status(unsigned),503);
 const forged=request();forged.body={albumId:'tampered'};assert.equal(await status(forged),503);
 localPolicy={...localPolicy,enabled:true};assert.equal(await status(request()),503); // Local-only mode blocks even signed Cloud requests.
 localPolicy={...localPolicy,enabled:false};
 authenticated=false;assert.equal(await status(request()),401);
 }finally{if(previous===undefined)delete process.env.CLOUD_DOWNLOADS_DISABLED;else process.env.CLOUD_DOWNLOADS_DISABLED=previous}
});

test('local Next proxy signs server-side; browser-supplied access headers are never trusted',async()=>{
 const previous=process.env.LOCAL_CLOUD_ACCESS_SECRET;
 const timestamp=String(Math.floor(Date.now()/1000));
 const body={albumId:'test'};
 let captured;
 const transpiled=ts.transpileModule(fs.readFileSync('app/api/v2/downloads/route.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText;
 const env={...process.env,INTERNAL_API_URL:'https://api.example.test'};
 const context={exports:{},process:{env},URL,console,fetch:async(url,options)=>{captured={url,options};return {ok:true,json:async()=>({success:true})}},require:id=>{
 if(id==='@/server/src/lib/local-cloud-access')return {signLocalCloudRequest};
 if(id==='next/server')return {NextResponse:{json:data=>data}};
 if(id==='@/lib/server/client-ip')return {getTrustedClientIp:()=>null};
 if(id==='@/lib/server/api-proxy-signature')return {signBackendRequest:()=>''};
 throw Error(id);
 }};
 vm.runInNewContext(transpiled,context);
 const req={headers:new Headers({authorization:'Bearer fixture','x-arcod-local-cloud-time':timestamp,'x-arcod-local-cloud-signature':'attacker'}),json:async()=>body};
 env.LOCAL_CLOUD_ACCESS_SECRET=secret;await context.exports.POST(req);
 const h=Object.fromEntries(Object.entries(captured.options.headers).map(([k,v])=>[k.toLowerCase(),v]));
 assert.equal(hasLocalCloudAccess({method:'POST',url:'/v2/downloads',headers:h,body:JSON.parse(captured.options.body)},secret),true);
 delete env.LOCAL_CLOUD_ACCESS_SECRET;await context.exports.POST(req);
 assert.equal(captured.options.headers['X-Arcod-Local-Cloud-Signature'],undefined);
});
