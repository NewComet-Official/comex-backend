import { createHash } from 'node:crypto';

export async function publicAgentProfile(db,email) {
  if (!email) return {name:'Team member',photo:''};
  const snap=await db.collection('users').doc(email).get();
  const p=snap.data() || {};
  return {name:String(p.displayName || p.name || email.split('@')[0]).trim().split(/\s+/)[0] || 'Team member',
    photo:p.logoBase64 || p.photoURL || p.photoUrl || ''};
}

// Keeps responses under the serverless size limit: only the newest images are sent.
export function limitImages(messages, keep=10) {
  for (let i=messages.length-1;i>=0;i--) if (messages[i].image && keep-- <= 0) delete messages[i].image;
  return messages;
}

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

// Only chats that need the team are tickets: a handoff was asked for, the AI could not solve it, or someone already worked on it.
// The later checks keep tickets created before `isTicket` existed.
export function isTicket(t={}) {
  return !!(t.isTicket || t.aiPaused || t.hasHumanReply || t.requestId || t.awaitingCustomerName || (t.status && t.status!=='new'));
}

export function createHelpdesk({getDb, allowed, verifyIdToken, resolveOwnerContext, ensureHumanRequest, sendMetaText, titleTicket, sendChannel}) {
  const key=(bot,channel,conv)=>createHash('sha256').update(JSON.stringify([bot,channel,conv])).digest('hex');
  const now=()=>new Date().toISOString();
  const ref=(db,bot,ch,conv)=>db.collection('helpdesk_conversations').doc(key(bot,ch,conv));
  async function append(r,role,text,extra={}) {
    if (!text) return;
    return r.collection('messages').add({role,text:String(text).slice(0,20000),createdAt:now(),...extra});
  }
  async function incoming(db,{businessId,source,conversationId,userMsg,route,image}) {
    const botSnap=await db.collection('user_bots').doc(businessId).get();
    if (!botSnap.exists || botSnap.data().deletedAt) return null;
    const b=botSnap.data(), r=ref(db,businessId,source,conversationId), stamp=now();
    // Plans without Helpdesk & Inbox get a normal AI reply and no ticket.
    if (allowed && !await allowed(b.owner)) return null;
    const state=await db.runTransaction(async tx=>{
      const snap=await tx.get(r), old=snap.data() || {};
      const data={...old,owner:b.owner,businessId,botName:b.displayName||b.name||'Agent',channel:source,conversationId,
        requestor:(old.requestor && old.requestor!==conversationId ? old.requestor : null) || route?.requestor || (source==='web'?'Website visitor':'Customer'),title:old.title || 'New conversation',status:old.aiPaused?'on_you':(old.status==='resolved'?'new':(old.status||'new')),
        aiPaused:!!old.aiPaused,hasHumanReply:!!old.hasHumanReply,createdAt:old.createdAt||stamp,updatedAt:stamp,lastMessage:String(userMsg).slice(0,500),
        ...(isTicket(old)?{isTicket:true}:{}),...(route?{route}: {})};
      tx.set(r,data,{merge:true}); return data;
    });
    const message = await append(r,'customer',userMsg,image?{image}:{});
    return {r,state,messageId:message?.id};
  }
  async function context(session) {
    const snap=await session.r.collection('messages').orderBy('createdAt','desc').limit(13).get();
    return snap.docs.filter(d=>d.id!==session.messageId).reverse().slice(-12).map(d=>{
      const m=d.data();
      return {role:m.role==='customer'?'user':'assistant',content:(m.role==='human'?'Human team member: '+m.text:m.text)+(m.image?' [image attached]':'')};
    });
  }
  // needsHuman makes the chat a ticket. pause:false raises the ticket while the AI keeps chatting.
  async function finish(session,result,needsHuman,{pause=true}={}) {
    const {r,state}=session;
    const snap=await r.get(); const current=snap.data() || state;
    if (current.aiPaused && !(needsHuman && pause)) return {silent:true};
    if (needsHuman) {
      await r.set({isTicket:true,status:'on_you',...(pause?{aiPaused:true}:{}),updatedAt:now()},{merge:true});
      session.state={...session.state,isTicket:true};
    }
    if (result?.answer) {
      await append(r,'ai',result.answer);
      await r.set({lastMessage:String(result.answer).slice(0,500),updatedAt:now()},{merge:true});
    }
    return {};
  }
  async function askName(session, result) {
    // The handoff is already wanted, so it is a ticket even if the customer never gives a name.
    await session.r.set({awaitingCustomerName:true,isTicket:true,status:'on_you',updatedAt:now()}, {merge:true});
    session.state={...session.state,isTicket:true};
    await finish(session,result,false);
  }
  async function receiveName(session, input) {
    const text=String(input).trim();
    const skipped=/^(skip|prefer not to (say|share)|no thanks|anonymous)$/i.test(text);
    const name=text.replace(/^(my name is|i am|i'm|call me)\s+/i,'').trim();
    if (!skipped && (!name || name.length>80 || !/^[\p{L}\p{M} .'-]+$/u.test(name) || name.split(/\s+/).length>6)) return false;
    const requestor=skipped?'Customer':name;
    await session.r.set({requestor,customerName:requestor,awaitingCustomerName:false},{merge:true});
    session.state={...session.state,requestor,customerName:requestor,awaitingCustomerName:false};
    return true;
  }
  async function handoff(db,session) {
    const {r,state}=session;
    const {requestId}=await ensureHumanRequest(db,{businessId:state.businessId,botName:state.botName,ownerEmail:state.owner,conversationId:state.conversationId,lastMessage:state.handoffReason || state.lastMessage,customerName:state.customerName || state.requestor});
    await r.set({requestId,isTicket:true},{merge:true});
    session.state={...session.state,isTicket:true};
    await db.collection('human_requests').doc(requestId).set({ticketPath:r.path,...(state.aiTitled?{title:state.subject||state.title,aiTitled:true}:{})},{merge:true});
    return requestId;
  }
  async function mirrorHumanRequest(db,request,role,text,extra={}) {
    if (!request?.businessId || !request?.conversationId) return;
    const r=ref(db,request.businessId,'web',request.conversationId);
    if (!(await r.get()).exists) return;
    await append(r,role,text,extra);
    await r.set({lastMessage:String(text).slice(0,500),updatedAt:now(),isTicket:true,...(role==='human'?{hasHumanReply:true}:{})},{merge:true});
  }
  async function previousWebMessages(db,request) {
    if (!request?.businessId || !request?.conversationId) return [];
    const r=ref(db,request.businessId,'web',request.conversationId);
    const snap=await r.collection('messages').orderBy('createdAt','asc').get();
    return limitImages(snap.docs.map(d=>({id:'history-'+d.id,...d.data()})))
      .filter(m=>m.createdAt < request.createdAt)
      .map(m=>({...m,sender:m.role==='customer'?'user':m.role==='ai'?'bot':'agent'}));
  }
  async function closeHumanRequest(db,request,requestId) {
    if (!request?.businessId || !request?.conversationId) return;
    const r=ref(db,request.businessId,'web',request.conversationId), snap=await r.get();
    if (snap.exists && snap.data().requestId===requestId)
      await r.set({status:'resolved',aiPaused:false,requestId:null,updatedAt:now()},{merge:true});
  }
  // Only AI titles are ever shown; a first or last message is never used as the title.
  const shownTitle=t=>t.aiTitled ? (t.subject||t.title) : 'New conversation';
  // Titles a few older tickets each time the list loads.
  async function backfillTitles(docs) {
    if (!titleTicket) return;
    const todo=docs.filter(d=>{const t=d.data();return !t.aiTitled && t.title && t.title!=='New conversation';}).slice(0,5);
    await Promise.all(todo.map(d=>titleTicket(d.ref,[d.data().title],d.data().customerName).catch(()=>null)));
  }
  async function handle(req,res,operation) {
    if(req.method!=='POST') return res.status(405).json({success:false});
    const user=await verifyIdToken(req);
    if(!user?.email) return res.status(401).json({success:false,message:'Sign in required.'});
    const db=getDb(), ctx=await resolveOwnerContext(db,user.email), owner=ctx.ownerEmail;
    try {
      if (allowed && !await allowed(owner)) return res.status(403).json({success:false,message:'Helpdesk & Inbox needs the Team+ plan or higher.'});
      if(operation==='list') {
        const read=()=>db.collection('helpdesk_conversations').where('owner','==',owner).get();
        const tickets=s=>s.docs.filter(d=>isTicket(d.data()));
        let docs=tickets(await read());
        if (docs.some(d=>!d.data().aiTitled)) { await backfillTitles(docs); docs=tickets(await read()); }
        const threads=docs.map(d=>{const {route,...v}=d.data();return {id:d.id,...v,title:shownTitle(v)};}).sort((a,b)=>String(b.updatedAt).localeCompare(String(a.updatedAt)));
        return res.json({success:true,threads});
      }
      const id=String(req.body?.id||'');
      if(!/^[a-f0-9]{64}$/.test(id)) return res.status(400).json({success:false,message:'Invalid conversation.'});
      const r=db.collection('helpdesk_conversations').doc(id), snap=await r.get(), t=snap.data();
      if(!t || t.owner!==owner) return res.status(404).json({success:false,message:'Conversation not found.'});
      if(operation==='detail') {
        const msgs=await r.collection('messages').orderBy('createdAt','asc').get();
        const {route,...thread}=t;
        return res.json({success:true,thread:{id,...thread,title:shownTitle(thread)},messages:limitImages(msgs.docs.map(d=>({id:d.id,...d.data()})))});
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
        const image=String(req.body.image||'');
        if(image && (image.length>250000 || !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+\/]+={0,2}$/.test(image))) return res.status(400).json({success:false,message:'That image could not be used. Try a smaller PNG or JPG.'});
        if(image && t.channel!=='web') return res.status(400).json({success:false,message:'Images can only be sent in website chats.'});
        const text=String(req.body.text||'').trim() || (image?'Sent an image':'');
        const picture=image?{image}:{};
        if(!text || text.length>20000) return res.status(400).json({success:false,message:'Enter a reply of up to 20,000 characters.'});
        await r.set({aiPaused:true,...(t.status==='resolved'?{}:{status:'on_you'}),updatedAt:now()},{merge:true});
        const profile=await publicAgentProfile(db,user.email);
        if(t.channel==='web') {
          const requestId=t.requestId || await handoff(db,{r,state:t});
          const hr=db.collection('human_requests').doc(requestId);
          const existing=(await hr.get()).data() || {};
          if(existing.status!=='active' || existing.agentEmail!==user.email) {
            const join={sender:'agent',text:`---${profile.name} Joined---`,isSystem:true,isJoin:true,agentName:profile.name,createdAt:now()};
            await hr.collection('messages').add(join);
            await append(r,'system',join.text,{agentName:profile.name});
          }
          await hr.set({status:'active',agentEmail:user.email,agentName:profile.name,agentPhoto:profile.photo,updatedAt:now(),lastMessage:text},{merge:true});
          await hr.collection('messages').add({sender:'agent',text,agentEmail:user.email,agentName:profile.name,agentPhoto:profile.photo,...picture,createdAt:now()});
        } else if(['whatsapp','instagram','messenger'].includes(t.channel)) {
          if(!t.route?.assetId || !t.route?.recipientId) throw new Error('Channel delivery details are unavailable.');
          const asset=await db.collection('meta_assets').doc(t.route.assetId).get();
          if(!asset.exists || asset.data().ownerEmail!==owner || asset.data().channel!==t.channel) throw new Error('Channel connection is unavailable.');
          await sendMetaText(t.route.assetId,asset.data(),t.route.recipientId,text);
        } else if(['telegram','email'].includes(t.channel) && sendChannel) {
          await sendChannel(t,owner,text);
        } else throw new Error('This channel cannot deliver replies.');
        await append(r,'human',text,{agentName:profile.name,agentPhoto:profile.photo,...picture});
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
  return {incoming,context,finish,askName,receiveName,handoff,mirrorHumanRequest,previousWebMessages,closeHumanRequest,handle,webState};
}