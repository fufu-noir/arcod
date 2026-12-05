// Isolated real components + in-memory backend. No production services or personal accounts.
const path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { chromium } = require('../../arcod-player/node_modules/playwright');
const esbuild = require('../../arcod-player/node_modules/esbuild');
const Fastify = require('../../server/node_modules/fastify');
const Database = require('../../server/node_modules/better-sqlite3');
const root = path.resolve(__dirname, '../..');
(async () => {
 const db = new Database(':memory:');
 const app = Fastify();
 const { issueRoutes } = await import(pathToFileURL(path.join(root, 'server/dist/routes/issues.js')));
 await app.register(issueRoutes, { db, authenticate: async h => h ? { uid: h.includes('admin') ? 'admin' : 'member', email:'fixture@example.invalid',emailVerified:true } : null, isAdmin:u=>u.uid==='admin', isBlocked:()=>({blocked:false}) });
 const stubs = {
  '@/components/auth-provider': `const guest=new URLSearchParams(location.search).has('guest');const user=guest?null:{uid:'member',getIdToken:async()=>location.search.includes('admin')?'admin':'member'};export const useAuth=()=>({user,isGuest:guest,loading:false});`,
  '@/lib/admin': 'export const checkIsAdmin=async user=>!!user;',
  '@/lib/api': `export async function reportIssue(payload){const r=await fetch('/api/player/issues',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer member'},body:JSON.stringify(payload)});const data=await r.json();if(!r.ok)throw new Error(data.error);return data}`,
  'next/link': `import React from 'react';export default function Link(props){return React.createElement('a',props)}`,
 };
 const builds = {}, css = {};
 for (const [screen,file,exportName] of [['site','components/report-issue.tsx','ReportIssueButton'],['player','arcod-player/src/components/ReportIssueButton.tsx','ReportIssueButton'],['admin','app/admin/issues/page.tsx','default']]) {
  const result=await esbuild.build({stdin:{contents:`import React from 'react';import {createRoot} from 'react-dom/client';import ${exportName==='default'?'Component':`{${exportName} as Component}`} from ${JSON.stringify(path.join(root,file))};createRoot(document.getElementById('root')).render(<Component/>);`,resolveDir:root,loader:'tsx'},bundle:true,write:false,outfile:'fixture.js',jsx:'automatic',format:'iife',plugins:[{name:'fixtures',setup(build){build.onResolve({filter:/.*/},args=>{if(stubs[args.path])return {path:args.path,namespace:'fixture'};if(/^react(?:\/|$)|^react-dom(?:\/|$)/.test(args.path))return {path:require.resolve(args.path,{paths:[root]})}});build.onLoad({filter:/.*/,namespace:'fixture'},args=>({contents:stubs[args.path],loader:'js',resolveDir:root}));}}]});
  builds[screen]=result.outputFiles.find(f=>f.path.endsWith('.js')).text; css[screen]=result.outputFiles.find(f=>f.path.endsWith('.css'))?.text || '';
 }
 app.get('/',async(req,reply)=>reply.type('text/html').send('<link rel="stylesheet" href="/app.css?screen='+req.query.screen+'"><div id="root"></div><script src="/app.js?screen='+(['site','player','admin'].includes(req.query.screen)?req.query.screen:'site')+'"></script>'));
 app.get('/app.css',async(req,reply)=>reply.type('text/css').send(css[req.query.screen] || ''));
 app.get('/app.js',async(req,reply)=>reply.type('application/javascript').send(builds[req.query.screen]));
 app.route({method:['GET','POST'],url:'/api/*',handler:async(req,reply)=>{const target=req.url.replace('/api/player/issues','/v2/issues').replace('/api/issues','/v2/issues').replace('/api/admin','/admin');const response=await app.inject({method:req.method,url:target,headers:req.headers,payload:req.body});reply.code(response.statusCode).type('application/json').send(response.body);}});
 const origin=await app.listen({host:'127.0.0.1',port:0});
 const browser=await chromium.launch({headless:true,args:['--no-sandbox']});
 try {
  for(const screen of ['site','player']) {
   const page=await browser.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
   await page.goto(origin+'/?screen='+screen);
   await page.getByRole('button',{name:'Report an issue',exact:true}).click();
   await page.getByLabel('Title',{exact:true}).fill('Playback issue '+screen);
   await page.getByLabel('Description',{exact:true}).fill('The track stops after the first minute.');
   // Simulate lost response after the server saved the report; retry must not duplicate it.
   let first=true;
   await page.route('**/api/**',async route=>{if(route.request().method()==='POST'&&first){first=false;await route.fetch();await route.abort();}else await route.continue();});
   await page.getByRole('button',{name:'Send report',exact:true}).click();await page.getByRole('alert').waitFor();
   assert.equal(await page.getByLabel('Title',{exact:true}).inputValue(),'Playback issue '+screen);
   await page.getByRole('button',{name:'Send report',exact:true}).click();await page.getByText('Report sent.',{exact:true}).waitFor();
   assert.equal(db.prepare('select count(*) as n from issue_reports where platform=?').get(screen).n,1);
   await page.getByRole('button',{name:'Done',exact:true}).click();
   await page.getByRole('button',{name:'Report an issue',exact:true}).click();assert.equal(await page.getByLabel('Title',{exact:true}).inputValue(),'');
   await page.mouse.click(2,2);await page.waitForFunction(()=>!document.querySelector('dialog').open);assert.equal(await page.locator('dialog').evaluate(e=>e.open),false);assert.deepEqual(errors,[]);
   console.log('PASS',screen,'submission, lost-response retry, no duplicate, reset, outside-click dismissal');await page.close();
  }
  const page=await browser.newPage();await page.goto(origin+'/?screen=admin');
  await page.getByRole('heading',{name:'Playback issue site'}).waitFor();await page.getByRole('heading',{name:'Playback issue player'}).waitFor();
  await page.getByRole('combobox',{name:'Status for Playback issue site',exact:true}).selectOption('resolved');
  await page.getByRole('heading',{name:'Playback issue site'}).waitFor({state:'detached'});
  assert.equal(db.prepare("select status from issue_reports where platform='site'").get().status,'resolved');
  await page.getByRole('combobox',{name:'Status',exact:true}).selectOption('all');await page.getByRole('heading',{name:'Playback issue site'}).waitFor();
  await page.getByRole('combobox',{name:'App',exact:true}).selectOption('player');await page.getByRole('heading',{name:'Playback issue site'}).waitFor({state:'detached'});
  console.log('PASS admin reads both platforms, updates persisted status, filters');await page.close();
 } finally {await browser.close();await app.close();db.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
