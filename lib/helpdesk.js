import { createHash } from 'node:crypto';

export function procedureInstructions(procedures, actions, actionName) {
  if (!Array.isArray(procedures)) return '';
  const valid = procedures.filter(p=>p && p.enabled !== false && typeof p.title==='string' && typeof p.trigger==='string' && Array.isArray(p.steps) && p.steps.some(s=>typeof s==='string' && s.trim())).slice(0,100);
  if (!valid.length) return '';
  const entries=valid.map(p=>{
    const action=(actions||[]).find(a=>a.id===p.webhookActionId);
    return {title:p.title.slice(0,120),trigger:p.trigger.slice(0,1000),steps:p.steps.filter(s=>typeof s==='string' && s.trim()).slice(0,50).map(s=>s.slice(0,2000)), ...(action?{action:actionName(action)}:{})};
  });
  return '\n\n[PINNED ANSWERS AND PROCEDURES]\nUse an exact matching Pinned Answer when available. For a matching procedure, follow its steps in order. Ask for missing information before continuing. Use the linked action when the procedure calls for it and required inputs are available. Never claim an action succeeded without a successful tool result. Do not invent business facts or steps. If no procedure matches, use the available knowledge and acknowledge missing information.\nProcedures (JSON):\n'+JSON.stringify(entries);
}

export function createHelpdesk({getDb, verifyIdToken, resolveOwnerContext, ensureHumanRequest, sendMetaText}) {
  const key=(bot,channel,conv)=>createHash('sha256').update(JSON.stringify([bot,channel,conv])).digest('hex');
  const now=()=>new Date().toISOString();
  const ref=(db,bot,ch,conv)=>db.collection('helpdesk_conversations').doc(key(bot,ch,conv));
  async function append(r,role,text) {
    if (!text) return;
    return r.collection('messages').add({role,text:String(text).slice(0,20000),createdAt:now()});
  }
  async function incoming(db,{businessId,source,conversationId,userMsg,route}) {
    const botSnap=await db.collection('user_bots').doc(businessId).get();
    if (!botSnap.exists || botSnap.data().deletedAt) return null;
    const b=botSnap.data(), r=ref(db,businessId,source,conversationId), stamp=now();
    const state=await db.runTransaction(async tx=>{
      const snap=await tx.get(r), old=snap.data() || {};
      const data={owner:b.owner,businessId,botName:b.displayName||b.name||'Agent',channel:source,conversationId,
        requestor:old.requestor || route?.requestor || conversationId,status:old.aiPaused?'on_you':(old.status==='resolved'?'new':(old.status||'new')),
        aiPaused:!!old.aiPaused,hasHumanReply:!!old.hasHumanReply,createdAt:old.createdAt||stamp,updatedAt:stamp,lastMessage:String(userMsg).slice(0,500),
        ...(route?{route}: {})};
      tx.set(r,data,{merge:true}); return data;
    });
    const message = await append(r,'customer',userMsg);
    return {r,state,messageId:message?.id};
  }
  async function context(session) {
    const snap=await session.r.collection('messages').orderBy('createdAt','desc').limit(13).get();
    return snap.docs.filter(d=>d.id!==session.messageId).reverse().slice(-12).map(d=>{
      const m=d.data();
      return {role:m.role==='customer'?'user':'assistant',content:m.role==='human'?'Human team member: '+m.text:m.text};
    });
  }
  async function finish(session,result,needsHuman) {
    const {r,state}=session;
    const snap=await r.get(); const current=snap.data() || state;
    if (needsHuman) {
      await r.set({status:'on_you',aiPaused:true,updatedAt:now()},{merge:true});
    } else if (current.aiPaused) return {silent:true};
    if (result?.answer) {
      await append(r,'ai',result.answer);
      await r.set({lastMessage:String(result.answer).slice(0,500),updatedAt:now()},{merge:true});
    }
    return {};
  }
  async function handoff(db,session) {
    const {r,state}=session;
    const {requestId}=await ensureHumanRequest(db,{businessId:state.businessId,botName:state.botName,ownerEmail:state.owner,conversationId:state.conversationId,lastMessage:state.lastMessage});
    await r.set({requestId},{merge:true}); return requestId;
  }
  async function mirrorHumanRequest(db,request,role,text) {
    if (!request?.businessId || !request?.conversationId) return;
    const r=ref(db,request.businessId,'web',request.conversationId);
    if (!(await r.get()).exists) return;
    await append(r,role,text);
    await r.set({lastMessage:String(text).slice(0,500),updatedAt:now(),...(role==='human'?{hasHumanReply:true}:{})},{merge:true});
  }
  async function closeHumanRequest(db,request,requestId) {
    if (!request?.businessId || !request?.conversationId) return;
    const r=ref(db,request.businessId,'web',request.conversationId), snap=await r.get();
    if (snap.exists && snap.data().requestId===requestId)
      await r.set({status:'resolved',aiPaused:false,requestId:null,updatedAt:now()},{merge:true});
  }
  async function handle(req,res,operation) {
    if(req.method!=='POST') return res.status(405).json({success:false});
    const user=await verifyIdToken(req);
    if(!user?.email) return res.status(401).json({success:false,message:'Sign in required.'});
    const db=getDb(), ctx=await resolveOwnerContext(db,user.email), owner=ctx.ownerEmail;
    try {
      if(operation==='list') {
        const snap=await db.collection('helpdesk_conversations').where('owner','==',owner).get();
        const threads=snap.docs.map(d=>{const {route,...v}=d.data();return {id:d.id,...v};}).sort((a,b)=>String(b.updatedAt).localeCompare(String(a.updatedAt)));
        return res.json({success:true,threads});
      }
      const id=String(req.body?.id||'');
      if(!/^[a-f0-9]{64}$/.test(id)) return res.status(400).json({success:false,message:'Invalid conversation.'});
      const r=db.collection('helpdesk_conversations').doc(id), snap=await r.get(), t=snap.data();
      if(!t || t.owner!==owner) return res.status(404).json({success:false,message:'Conversation not found.'});
      if(operation==='detail') {
        const msgs=await r.collection('messages').orderBy('createdAt','asc').get();
        const {route,...thread}=t;
        return res.json({success:true,thread:{id,...thread},messages:msgs.docs.map(d=>({id:d.id,...d.data()}))});
      }
      if(operation==='update') {
        const patch={updatedAt:now()};
        if(['new','on_you','resolved','on_hold'].includes(req.body.status)) patch.status=req.body.status;
        if(typeof req.body.aiPaused==='boolean') patch.aiPaused=req.body.aiPaused;
        if(patch.aiPaused===true && !patch.status && t.status!=='resolved') patch.status='on_you';
        if(t.channel==='web' && patch.aiPaused===true) await handoff(db,{r,state:t});
        if(t.channel==='web' && patch.aiPaused===false && t.requestId) {
          await db.collection('human_requests').doc(t.requestId).set({status:'closed',updatedAt:now()},{merge:true});
          patch.requestId=null;
        }
        await r.set(patch,{merge:true}); return res.json({success:true});
      }
      if(operation==='reply') {
        const text=String(req.body.text||'').trim();
        if(!text || text.length>20000) return res.status(400).json({success:false,message:'Enter a reply of up to 20,000 characters.'});
        await r.set({aiPaused:true,...(t.status==='resolved'?{}:{status:'on_you'}),updatedAt:now()},{merge:true});
        if(t.channel==='web') {
          const requestId=t.requestId || await handoff(db,{r,state:t});
          const hr=db.collection('human_requests').doc(requestId);
          await hr.set({status:'active',agentEmail:user.email,updatedAt:now(),lastMessage:text},{merge:true});
          await hr.collection('messages').add({sender:'agent',text,agentEmail:user.email,createdAt:now()});
        } else if(['whatsapp','instagram','messenger'].includes(t.channel)) {
          if(!t.route?.assetId || !t.route?.recipientId) throw new Error('Channel delivery details are unavailable.');
          const asset=await db.collection('meta_assets').doc(t.route.assetId).get();
          if(!asset.exists || asset.data().ownerEmail!==owner || asset.data().channel!==t.channel) throw new Error('Channel connection is unavailable.');
          await sendMetaText(t.route.assetId,asset.data(),t.route.recipientId,text);
        } else throw new Error('This channel cannot deliver replies.');
        await append(r,'human',text);
        await r.set({lastMessage:text.slice(0,500),updatedAt:now(),hasHumanReply:true},{merge:true});
        return res.json({success:true});
      }
      return res.status(404).json({success:false});
    } catch(err) { console.error('[Helpdesk]',err.message); return res.status(500).json({success:false,message:err.message||'Helpdesk failed.'}); }
  }
  async function webState(req,res) {
    if(req.method!=='POST') return res.status(405).json({success:false});
    const {businessId,conversationId}=req.body||{};
    if(!businessId || !conversationId || typeof businessId!=='string' || typeof conversationId!=='string') return res.status(400).json({success:false});
    const snap=await ref(getDb(),businessId,'web',conversationId).get(), t=snap.data();
    return res.json({success:true,requestId:t?.aiPaused ? t.requestId||null : null});
  }
  return {incoming,context,finish,handoff,mirrorHumanRequest,closeHumanRequest,handle,webState};
}

