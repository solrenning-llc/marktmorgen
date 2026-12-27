/**
 * Codex M's DEL-boundary lease-expiry probe on #3156 (tests/m-3156-expired-delete-observed.proof.ts, SHA256 4cabdc83,
 * kept frozen beside this file), with one change only: the team's delete is also found when it is sent inside the
 * closing walk's fenced step (lib/closed-store-data.ts, CLOSING_FENCED), which names its keys in KEYS. Once every delete
 * of the preparation is fenced there is no bare DEL of the team left for the frozen probe to pause at, and its first
 * check ("the actual plan reactivation was reached") fails for that reason alone. Writers and clock unchanged.
 *
 * One assertion follows the erasing mark (Codex N1's HIGH on #3156, coordinator's decision C5-20261119-0235): the mark is
 * the preparation's first fenced change, so at the team's delete it is already there and the plan is refused (a payment
 * for it is returned, tests/erasing-mark.test.ts). Before the walk the plan still starts; at either point the store's
 * team is kept, which is what this probe was written for.
 *
 * Since #5209 the preparation deletes only the teammates' index, and the walk deletes the team's record once the store
 * is gone: the probe pauses at that first step of the team's delete, while the store is there.
 */
import {eraseClosed,markDue,WALK_KEY}from'@/lib/closed-store-data';
import {claimHandle,storeForEmail,storeRef}from'@/lib/store';
import {putMember,readTeam}from'@/lib/team';
import {store as redis}from'./redis-stub';
import {closeForErasure,reactivate}from'./closed-for-erasure';
import {is,done,part}from'./check';
globalThis.fetch=(async()=>new Response('{}',{status:500}))as typeof fetch;
const owner='lease-owner@example.test',member='teammate@example.test';
const original=redis.pipeline.bind(redis);
async function main(){
 for(const at of ['before-walk','before-team-delete']as const){
  redis.pipeline=original;redis.clear();
  await original([['HSET',WALK_KEY,'phase','idle','cursor','0','started',1,'finished',1]]);
  await claimHandle(owner,'leaseprobe','Synthetic studio','');
  const store=(await storeForEmail(owner))!;
  const added=await putMember(store,member,'admin');
  if(!added)throw Error('Synthetic member setup failed');
  await closeForErasure(owner);await markDue(storeRef(store),Date.now()-1000);
  const key=`nl:team:${store.sid}`;let reads=0,reached=false,renewed=false,renewedBeforeDelete=false;
  if(at==='before-walk'){await reactivate(owner);reached=true;}
  else redis.pipeline=(async(commands:(string|number)[][])=>{
   if(commands.some(c=>c[0]==='EVAL'&&String(c[1]).startsWith('-- marktmorgen:extend:v1')&&String(c[3]).startsWith('nl:store:lock:'))){
    const reply=await original(commands);renewed=reply[0]===1;return reply;
   }
   const ofTeam=(k:unknown)=>k===key||String(k).startsWith('nl:team:of:');
   const team=commands.some(c=>(c[0]==='DEL'&&c.slice(1).some(ofTeam))||
    (c[0]==='EVAL'&&String(c[1]).startsWith('-- marktmorgen:closing-fenced:v1')&&c.slice(3,3+Number(c[2])).some(ofTeam)));
   if(team)reads++;
   if(!reached&&team){
    renewedBeforeDelete=renewed;reached=true;
    redis.advance(120001);
    await reactivate(owner).catch(()=>{});
   }
   return original(commands);
  })as typeof redis.pipeline;
  let outcome='completed';try{await eraseClosed(Date.now()+60000,async()=>{});}catch(error){outcome=error instanceof Error?error.name:'threw';}finally{redis.pipeline=original;}
  const current=await storeForEmail(owner);const team=await readTeam(store.sid);
  console.log('M_LEASE_OBSERVATION',JSON.stringify({at,reached,reads,renewedBeforeDelete,outcome,record:!!current,running:current?.subscriptionActive,members:team.members.map(m=>m.email)}));
  part(at);
  is('the actual plan reactivation was reached',reached,true);
  is(at==='before-walk'?'the real reactivated store remains active':'past the erasing mark the plan is refused, the store kept as it is',!!current&&current.subscriptionActive,at==='before-walk');
  is('the store is still there',!!current,true);
  is('the active store keeps its existing team',team.members.map(m=>m.email),[member]);
 }
 done();
}
void main();
