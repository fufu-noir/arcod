import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { issueRoutes } from '../dist/routes/issues.js';

async function fixture(t) {
    const db = new Database(':memory:'), app = Fastify();
    const users = {
        member: { uid:'member',email:'member@example.invalid',emailVerified:true },
        second: { uid:'second',email:'second@example.invalid',emailVerified:true },
        unverified: { uid:'unverified',email:'new@example.invalid',emailVerified:false },
        blocked: { uid:'blocked',email:'blocked@example.invalid',emailVerified:true },
        admin: { uid:'admin',email:'admin@example.invalid',emailVerified:true },
    };
    await app.register(issueRoutes, { db, authenticate:async header => users[header] || null, isAdmin:u=>u.uid==='admin', isBlocked:id=>({blocked:id==='blocked'}) });
    t.after(async()=>{ await app.close(); db.close(); });
    const request = (method,url,payload,who='member') => app.inject({method,url,payload,headers:{authorization:who}});
    const report = (n=0,overrides={}) => ({title:'Playback stops',description:'Playback stops after the first minute.',category:'playback',platform:'player',page:'/artist/123',requestKey:n.toString(16).padStart(32,'0'),...overrides});
    return {db,request,report};
}

test('submission requires verified unblocked auth; validation rejects malformed and sensitive URL context',async t=>{
 const {request,report}=await fixture(t);
 for(const [who,expected] of [['',401],['unverified',403],['blocked',403]]) assert.equal((await request('POST','/v2/issues',report(),who)).statusCode,expected);
 for(const overrides of [{title:'  '},{description:'short'},{platform:'evil'},{platform:['site']},{category:['playback']},{category:'unknown'},{requestKey:'oops'},{page:'https://example.com'},{page:'/stream?t=secret'},{page:'//evil.test'},{page:'/a#secret'},{page:'/x\\evil'},{title:'x'.repeat(121)}]) assert.equal((await request('POST','/v2/issues',report(0,overrides))).statusCode,400);
});

test('persists identity from auth, deduplicates retries and enforces hourly limits without blocking retry',async t=>{
 const {request,report,db}=await fixture(t);
 const first=await request('POST','/v2/issues',report(0,{userId:'admin',userEmail:'forged',status:'resolved'}));
 assert.equal(first.statusCode,201);
 const duplicate=await request('POST','/v2/issues',report());assert.equal(duplicate.statusCode,200);assert.equal(duplicate.json().id,first.json().id);
 const saved=db.prepare('select * from issue_reports').get();assert.equal(saved.userId,'member');assert.equal(saved.userEmail,'member@example.invalid');assert.equal(saved.status,'open');
 for(let n=1;n<5;n++)assert.equal((await request('POST','/v2/issues',report(n))).statusCode,201);
 assert.equal((await request('POST','/v2/issues',report(5))).statusCode,429);
 assert.equal((await request('POST','/v2/issues',report())).statusCode,200);
 assert.equal((await request('POST','/v2/issues',report(),'second')).statusCode,201);
});

test('only admins can read and triage; filters and pagination work',async t=>{
 const {request,report,db}=await fixture(t);
 const id=(await request('POST','/v2/issues',report())).json().id;
 for(const method of ['GET','POST']){
  const url=method==='GET'?'/admin/issues':`/admin/issues/${id}`;
  assert.equal((await request(method,url,method==='POST'?{status:'resolved'}:undefined,'')).statusCode,401);
  assert.equal((await request(method,url,method==='POST'?{status:'resolved'}:undefined)).statusCode,403);
 }
 assert.equal((await request('POST',`/admin/issues/${id}`,{status:'invalid'},'admin')).statusCode,400);
 assert.equal((await request('POST','/admin/issues/missing',{status:'resolved'},'admin')).statusCode,404);
 assert.equal((await request('POST',`/admin/issues/${id}`,{status:'resolved'},'admin')).statusCode,200);
 assert.equal(db.prepare('select updatedBy from issue_reports where id=?').get(id).updatedBy,'admin');
 assert.equal((await request('GET','/admin/issues?status=open',undefined,'admin')).json().total,0);
 const list=await request('GET','/admin/issues?platform=player&status=resolved',undefined,'admin');assert.equal(list.json().total,1);assert.equal(list.headers['cache-control'],'no-store');assert.equal(list.json().reports[0].requestKey,undefined);
 assert.equal((await request('GET','/admin/issues?platform=site',undefined,'admin')).json().total,0);
 assert.equal((await request('GET','/admin/issues?page=2',undefined,'admin')).json().reports.length,0);
 for(const q of ['page=-1','page=1.5','status=wrong','platform=wrong'])assert.equal((await request('GET','/admin/issues?'+q,undefined,'admin')).statusCode,400);
});
