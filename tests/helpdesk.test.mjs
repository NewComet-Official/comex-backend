import test from 'node:test';
import assert from 'node:assert/strict';
import {createHelpdesk, procedureInstructions, publicAgentProfile} from '../lib/helpdesk.js';

function memoryDb() {
  const data=new Map(); let seq=0;
  const snap=path=>({exists:data.has(path),data:()=>data.get(path)});
  const doc=path=>({
    path, id:path.split('/').at(-1), get:async()=>snap(path),
    set:async(v,opt)=>data.set(path,opt?.merge?{...data.get(path),...v}:v),
    collection:n=>collection(path+'/'+n)
  });
  const collection=path=>({
    doc:id=>doc(path+'/'+id),
    add:async v=>{const r=doc(path+'/'+(++seq));await r.set(v);return r;},
    orderBy(){const get=async()=>({docs:[...data.keys()].filter(k=>k.startsWith(path+'/')).map(k=>({...snap(k),id:k.split('/').at(-1)}))});return {get,limit:()=>({get})};},
    where(field,op,value){return {get:async()=>({docs:[...data.keys()].filter(k=>k.startsWith(path+'/') && k.split('/').length===2 && data.get(k)[field]===value).map(k=>({...snap(k),id:k.split('/').at(-1)}))})};}
  });
  return {collection,runTransaction:async fn=>fn({get:r=>r.get(),set:(r,v,o)=>r.set(v,o)})};
}
function response() {return {code:200,status(n){this.code=n;return this;},json(v){return v;}};}
test('only enabled procedures and linked action names enter the prompt',()=>{
  const p=procedureInstructions([{title:'Cancel',trigger:'Cancellation',steps:['Verify','Confirm'],enabled:true,webhookActionId:'a'},{title:'Hidden',trigger:'x',steps:['x'],enabled:false}],[{id:'a'}],a=>a.id);
  assert.match(p,/Cancel/);assert.match(p,/Confirm/);assert.match(p,/"action":"a"/);assert.doesNotMatch(p,/Hidden/);
  assert.equal(procedureInstructions([],[],a=>a.id),'');
});
test('shared thread supports handoff, replies, status and channel delivery',async()=>{
  const db=memoryDb(); await db.collection('user_bots').doc('bot').set({owner:'owner@example.com',name:'Bot'});
  await db.collection('meta_assets').doc('asset').set({ownerEmail:'owner@example.com',channel:'whatsapp'});
  const delivered=[];
  const hd=createHelpdesk({getDb:()=>db,verifyIdToken:async()=>({email:'owner@example.com'}),resolveOwnerContext:async()=>({ownerEmail:'owner@example.com'}),ensureHumanRequest:async()=>({requestId:'req'}),sendMetaText:async(...a)=>delivered.push(a)});
  const session=await hd.incoming(db,{businessId:'bot',source:'whatsapp',conversationId:'wa-1',userMsg:'Hello',route:{assetId:'asset',recipientId:'123'}});
  await hd.finish(session,{answer:'I do not know'},true);
  const id=session.r.id;
  let r=response();const list=await hd.handle({method:'POST',body:{}},r,'list');
  assert.equal(list.threads[0].status,'on_you');assert.equal(list.threads[0].aiPaused,true);
  const reply=await hd.handle({method:'POST',body:{id,text:'Team reply'}},response(),'reply');
  assert.equal(reply.success,true);assert.equal(delivered[0][2],'123');
  const detail=await hd.handle({method:'POST',body:{id}},response(),'detail');
  assert.deepEqual(detail.messages.map(m=>m.role),['customer','ai','human']);
  await hd.handle({method:'POST',body:{id,status:'resolved'}},response(),'update');
  await hd.handle({method:'POST',body:{id,text:'Final note'}},response(),'reply');
  assert.equal((await hd.handle({method:'POST',body:{id}},response(),'detail')).thread.status,'resolved');
});
test('web takeover creates a live request and delivers a human message',async()=>{
  const db=memoryDb();await db.collection('user_bots').doc('bot').set({owner:'o'});
  const hd=createHelpdesk({getDb:()=>db,verifyIdToken:async()=>({email:'o'}),resolveOwnerContext:async()=>({ownerEmail:'o'}),ensureHumanRequest:async()=>({requestId:'req'}),sendMetaText:async()=>{}});
  const s=await hd.incoming(db,{businessId:'bot',source:'web',conversationId:'c',userMsg:'Hi'});
  await hd.handle({method:'POST',body:{id:s.r.id,aiPaused:true}},response(),'update');
  await hd.handle({method:'POST',body:{id:s.r.id,text:'Hello'}},response(),'reply');
  const state=await hd.webState({method:'POST',body:{businessId:'bot',conversationId:'c'}},response());
  assert.equal(state.requestId,'req');
  await hd.handle({method:'POST',body:{id:s.r.id,aiPaused:false}},response(),'update');
  assert.equal((await hd.webState({method:'POST',body:{businessId:'bot',conversationId:'c'}},response())).requestId,null);
});


test('name collection updates the requestor and preserves earlier messages',async()=>{
  const db=memoryDb();await db.collection('user_bots').doc('bot').set({owner:'owner',name:'Bot'});
  let handoffArgs;
  const hd=createHelpdesk({getDb:()=>db,verifyIdToken:async()=>({email:'owner'}),resolveOwnerContext:async()=>({ownerEmail:'owner'}),ensureHumanRequest:async(_db,args)=>{handoffArgs=args;return {requestId:'req'};}});
  const first=await hd.incoming(db,{businessId:'bot',source:'web',conversationId:'conv-id',userMsg:'Please help'});
  assert.equal(first.state.requestor,'Website visitor');
  await hd.askName(first,{answer:'What name should I use?'});
  const next=await hd.incoming(db,{businessId:'bot',source:'web',conversationId:'conv-id',userMsg:'My name is Alex Smith'});
  assert.equal(next.state.awaitingCustomerName,true);
  assert.equal(await hd.receiveName(next,'My name is Alex Smith'),true);
  await hd.finish(next,null,true);await hd.handoff(db,next);
  assert.equal(handoffArgs.customerName,'Alex Smith');
  const history=await hd.previousWebMessages(db,{businessId:'bot',conversationId:'conv-id',createdAt:'9999'});
  assert.deepEqual(history.map(m=>m.sender),['user','bot','user']);
});
test('web replies include the employee profile and a single join event',async()=>{
  const db=memoryDb();await db.collection('user_bots').doc('bot').set({owner:'owner'});
  await db.collection('users').doc('owner').set({displayName:'Alex Smith',logoBase64:'data:image/png;base64,abc'});
  assert.deepEqual(await publicAgentProfile(db,'owner'),{name:'Alex',photo:'data:image/png;base64,abc'});
  const hd=createHelpdesk({getDb:()=>db,verifyIdToken:async()=>({email:'owner'}),resolveOwnerContext:async()=>({ownerEmail:'owner'}),ensureHumanRequest:async()=>({requestId:'req'})});
  const s=await hd.incoming(db,{businessId:'bot',source:'web',conversationId:'c',userMsg:'Hi'});
  for(const text of ['Hello','Anything else?']) await hd.handle({method:'POST',body:{id:s.r.id,text}},response(),'reply');
  const d=await hd.handle({method:'POST',body:{id:s.r.id}},response(),'detail');
  assert.deepEqual(d.messages.map(m=>m.role),['customer','system','human','human']);
  assert.equal(d.messages[1].text,'---Alex Joined---');assert.equal(d.messages[2].agentPhoto,'data:image/png;base64,abc');
});
