import test from 'node:test';
import assert from 'node:assert/strict';
import { assessProjectCreateJournal, buildProjectCommand, confirmedProjectCreateReceipt, distinctProjectCommandId, parseProjectAction, parseProjectCreateAcknowledgement, parseProjectCreateIntentLookup, projectMutationRpc } from '../src/features/projects/project-command.ts';
import { parseProjectList, parseProjectDetail, parseOwnProjectRequests } from '../src/features/projects/project-contract.ts';
import { matchesFormAccount } from '../src/lib/form-account.ts';
import { projectCoreEnabled } from '../src/features/projects/project-config.ts';
import { canSendProjectCreate, sameProjectJournalSnapshot } from '../src/features/projects/pending-create.ts';
import { recoveryNoteActionLabel, recoveryNoteSummary } from '../src/features/projects/project-recovery-copy.ts';
import { planProjectAccountRecheck } from '../src/features/projects/project-account-recheck.ts';
import { readFile } from 'node:fs/promises';
const id='11111111-1111-4111-8111-111111111111', command='22222222-2222-4222-8222-222222222222', time='2026-10-22T10:00:00Z';
test('project creation avoids browser reads of its HttpOnly session',async()=>{
  const component=await readFile(new URL('../src/features/projects/project-create.tsx',import.meta.url),'utf8');
  const actions=await readFile(new URL('../src/app/app/projects/actions.ts',import.meta.url),'utf8');
  assert.doesNotMatch(component,/createBrowserClient|auth\.getSession|onAuthStateChange|window\.location\.reload/);
  assert.match(component,/initialCheck:initialServerCheck\.current,visible:document\.visibilityState==='visible'/);
  assert.match(component,/const decision=planProjectAccountRecheck\(/);
  assert.match(component,/if\(decision==='skip'\)return;\s*setChecking\(true\);\s*if\(decision==='defer'\)\{deferredAccountRecheck\.current=true;return;\}/);
  assert.match(component,/function finishBusy\(\)\{\s*busy\.current=false;[\s\S]*?window\.dispatchEvent\(new Event\('focus'\)\)/);
  assert.match(component,/if\(current\.status==='account_changed'\)\{account\.current=null;router\.replace\('\/app'\);return;\}/);
  assert.match(actions,/export async function findUnresolvedProjectCreate\(expectedAccountId:string\):Promise<ProjectCreateIntentLookup\|\{status:'account_changed'\}>/);
  assert.match(actions,/if\(!matchesExpectedAccountId\(expectedAccountId,member\.user\.id\)\)return \{status:'account_changed'\}/);
  assert.match(component,/return <div className="project-form" aria-busy=\{checking\|\|sending\}>\s*\{checking\?</);
});
test('a resumed busy project page masks details and checks identity when the action settles',()=>{
  const input={active:true,initialCheck:false,visible:true,inFlight:false,busy:true,deferred:false,lastCheckedAt:1000,now:1200};
  assert.equal(planProjectAccountRecheck(input),'defer');
  assert.equal(planProjectAccountRecheck({...input,busy:false,deferred:true}),'check','the deferred identity check bypasses the ordinary debounce');
  assert.equal(planProjectAccountRecheck({...input,busy:false,deferred:false}),'skip','ordinary duplicate focus events stay throttled');
  assert.equal(planProjectAccountRecheck({...input,visible:false}),'skip');
  assert.equal(planProjectAccountRecheck({...input,active:false}),'skip');
});
test('project recovery copy uses counts and clear actions without exposing command identifiers',()=>{
  assert.equal(recoveryNoteSummary(1),'This device has 1 saved project recovery note.');
  assert.equal(recoveryNoteSummary(3),'This device has 3 saved project recovery notes.');
  assert.equal(recoveryNoteActionLabel(0,1),'Review saved project');
  assert.equal(recoveryNoteActionLabel(1,3),'Review saved project 2 of 3');
  assert.throws(()=>recoveryNoteSummary(0),/count is out of bounds/);
  assert.throws(()=>recoveryNoteActionLabel(3,3),/position is out of bounds/);
});
test('starting a new project after recovery requires a distinct valid command ID',()=>{
  const next='33333333-3333-4333-8333-333333333333';
  assert.equal(distinctProjectCommandId(command,next),next);
  assert.throws(()=>distinctProjectCommandId(command,command),/fresh project command ID/);
  assert.throws(()=>distinctProjectCommandId([next,command],command),/fresh project command ID/);
  assert.throws(()=>distinctProjectCommandId(command,'not-a-uuid'),/fresh project command ID/);
});
test('reviewed browser journal cleanup requires the same complete row and marker set',()=>{
  const row={accountId:id,commandId:command,payload:{kind:'create',title:'Idea',description:'Details',visibility:'private'}};
  const reviewed={status:'conflict',pending:row,markers:[command,'33333333-3333-4333-8333-333333333333']};
  assert.equal(sameProjectJournalSnapshot(reviewed,{...reviewed,markers:[...reviewed.markers].reverse()}),true);
  assert.equal(sameProjectJournalSnapshot(reviewed,{...reviewed,pending:{...row,payload:{...row.payload,title:'New idea'}}}),false);
  assert.equal(sameProjectJournalSnapshot(reviewed,{...reviewed,markers:[command,'44444444-4444-4444-8444-444444444444']}),false);
  assert.equal(sameProjectJournalSnapshot(reviewed,{status:'marked',markers:reviewed.markers}),false);
  assert.equal(sameProjectJournalSnapshot(reviewed,{status:'unavailable'}),false);
});
const form=(values={kind:'create',title:' Test ',description:' Description ',visibility:'private'})=>{const f=new FormData();f.set('command_id',command);for(const [key,value] of Object.entries(values))f.set(key,value);return f;};
const card=()=>({id,title:'Test',description:'Description',status:'ideation',visibility:'public',created_at:time,updated_at:time,revision:'1',relation:'none',member_count:1});
test('project core is explicitly limited to the pinned validation backend',()=>{
  const keys=['ACCOUNT_ENVIRONMENT','ENABLE_PROJECT_CORE','ENABLE_MEMBER_PLATFORM','ENABLE_MEMBER_PLATFORM_PRODUCTION','NEXT_PUBLIC_SUPABASE_URL','NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY','NODE_ENV'];
  const previous=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
  try {
    Object.assign(process.env,{ACCOUNT_ENVIRONMENT:'validation',ENABLE_PROJECT_CORE:'true',ENABLE_MEMBER_PLATFORM:'true',NEXT_PUBLIC_SUPABASE_URL:'https://gvvqlfachzbufstzoiwi.supabase.co',NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_fixture',NODE_ENV:'development'});
    assert.equal(projectCoreEnabled(),true);
    process.env.ENABLE_PROJECT_CORE='false';assert.equal(projectCoreEnabled(),false);
    process.env.ENABLE_PROJECT_CORE='true';process.env.NEXT_PUBLIC_SUPABASE_URL='https://huftzhfqnnslvnfzvbex.supabase.co';assert.equal(projectCoreEnabled(),false);
    process.env.ACCOUNT_ENVIRONMENT='production';process.env.ENABLE_MEMBER_PLATFORM_PRODUCTION='true';assert.equal(projectCoreEnabled(),false);
    process.env.ACCOUNT_ENVIRONMENT='test';assert.equal(projectCoreEnabled(),false);
  } finally {for(const k of keys){if(previous[k]===undefined)delete process.env[k];else process.env[k]=previous[k];}}
});
test('only exact confirmed project creation receipts resolve',()=>{
  assert.equal(confirmedProjectCreateReceipt({status:'saved',project_id:id}),id);
  for(const value of [null,[],{}, {status:'saved',project_id:'bad'}, {status:'denied',project_id:id}, {status:'saved',project_id:id,title:'private'}]) assert.equal(confirmedProjectCreateReceipt(value),null);
  assert.equal(confirmedProjectCreateReceipt({get status(){throw Error('unexpected');},project_id:id}),null);
});
test('server create-intent lookup distinguishes clear, recoverable and unsafe states',()=>{
  const payload={kind:'create',title:'A robot arm',description:'Build and test a small arm.',visibility:'private'};
  assert.deepEqual(parseProjectCreateIntentLookup({status:'clear',generation:'4'}),{status:'clear',generation:'4'});
  assert.deepEqual(parseProjectCreateIntentLookup({status:'unresolved',generation:'4',command_id:command,project_id:id,payload}),{
    status:'unresolved',generation:'4',intent:{commandId:command,projectId:id,payload}
  });
  assert.deepEqual(parseProjectCreateIntentLookup({status:'unresolved',generation:'1',command_id:command,project_id:null,payload:null}),{
    status:'unresolved',generation:'1',intent:{commandId:command,projectId:null,payload:null}
  });
  for(const value of [null,{}, {status:'unavailable'}, {status:'clear',generation:'0'}, {status:'clear',generation:'01'}, {status:'clear',generation:'1',project_id:id},
    {status:'unresolved',generation:'1',command_id:'bad',project_id:id,payload},
    {status:'unresolved',generation:'1',command_id:command,project_id:'bad',payload},
    {status:'unresolved',generation:'1',command_id:command,project_id:id,payload:{...payload,owner_id:id}},
    {status:'unresolved',generation:'1',command_id:command,project_id:id,payload:{...payload,title:'  not normalized  '}}]) {
    assert.deepEqual(parseProjectCreateIntentLookup(value),{status:'unavailable'});
  }
});
test('project recovery only enables acknowledgment when the local journal is unambiguous',()=>{
  const payload={kind:'create',title:'A robot arm',description:'Build and test a small arm.',visibility:'private'};
  const intent={commandId:command,projectId:id,payload};
  const same={accountId:id,commandId:command,payload};
  const older={accountId:id,commandId:'33333333-3333-4333-8333-333333333333',payload:{...payload,title:'Older idea'}};
  assert.equal(assessProjectCreateJournal({status:'empty'},intent).canAcknowledge,true);
  assert.equal(assessProjectCreateJournal({status:'ready',pending:same},intent).canAcknowledge,true);
  assert.equal(assessProjectCreateJournal({status:'marked',markers:[command]},intent).canAcknowledge,true);
  const staleMarker=assessProjectCreateJournal({status:'marked',markers:[older.commandId]},intent);
  assert.equal(staleMarker.canAcknowledge,false);assert.equal(staleMarker.journalUnavailable,true);
  const reviewedOlder=assessProjectCreateJournal({status:'conflict',pending:older,markers:[command]},intent);
  assert.equal(reviewedOlder.canAcknowledge,false);assert.equal(reviewedOlder.olderLocal,older);
  const contradictory=assessProjectCreateJournal({status:'conflict',pending:same,markers:[older.commandId]},intent);
  assert.equal(contradictory.canAcknowledge,false);assert.equal(contradictory.journalUnavailable,true);
  const stale=assessProjectCreateJournal({status:'conflict',pending:same,markers:[command,older.commandId]},intent);
  assert.equal(stale.canAcknowledge,false);assert.deepEqual(stale.staleMarkers,[older.commandId]);
  const markerOnly=assessProjectCreateJournal({status:'marked',markers:[older.commandId]},intent);
  assert.equal(markerOnly.canAcknowledge,false);assert.deepEqual(markerOnly.staleMarkers,[older.commandId]);
  const markerOnlyCurrentAndStale=assessProjectCreateJournal({status:'marked',markers:[command,older.commandId]},intent);
  assert.equal(markerOnlyCurrentAndStale.canAcknowledge,false);assert.deepEqual(markerOnlyCurrentAndStale.staleMarkers,[older.commandId]);
  assert.equal(assessProjectCreateJournal({status:'unavailable'},intent).canAcknowledge,false);
});
test('saved retries require the same durable row after acquiring the account lock',()=>{
  const payload={kind:'create',title:'A robot arm',description:'Build and test a small arm.',visibility:'private'};
  const item={accountId:id,commandId:command,payload};
  assert.equal(canSendProjectCreate(item,{status:'ready',pending:item},true),true);
  assert.equal(canSendProjectCreate(item,{status:'empty'},true),false);
  assert.equal(canSendProjectCreate(item,{status:'marked',markers:[command]},true),false);
  assert.equal(canSendProjectCreate(item,{status:'ready',pending:{...item,commandId:'33333333-3333-4333-8333-333333333333'}},true),false);
  assert.equal(canSendProjectCreate(item,{status:'empty'},false),true,'only the explicit new-create path may send without a saved row');
});
test('create intent acknowledgements require an exact confirmed owner projection',()=>{
  assert.deepEqual(parseProjectCreateAcknowledgement({status:'acknowledged',project_id:id}),{status:'acknowledged',projectId:id});
  assert.deepEqual(parseProjectCreateAcknowledgement({status:'acknowledged',project_id:null}),{status:'acknowledged',projectId:null});
  assert.deepEqual(parseProjectCreateAcknowledgement({status:'conflict'}),{status:'conflict'});
  for(const value of [null,{}, {status:'acknowledged',project_id:'bad'}, {status:'acknowledged',project_id:id,owner_id:command}]) {
    assert.deepEqual(parseProjectCreateAcknowledgement(value),{status:'unavailable'});
  }
  assert.equal(parseProjectAction({status:'unresolved_create'},'create').status,'unresolved_create');
  assert.equal(parseProjectAction({status:'stale_create'},'create').status,'stale_create');
  assert.equal(parseProjectAction({status:'unresolved_create'},'update').status,'error');
});
test('creation trims copy and excludes forged authority',()=>{const f=form();f.set('user_id','forged');f.set('role','admin');assert.deepEqual(buildProjectCommand(f),{kind:'create',p_command:{kind:'create',title:'Test',description:'Description',visibility:'private'},p_command_id:command});});
test('project mutation RPC binds every action to the server-verified account',()=>{
  const create=buildProjectCommand(form());
  assert.ok(create);
  assert.deepEqual(projectMutationRpc(create,'4',id),{
    name:'mutate_project_for_account_v1',
    args:{p_command:create.p_command,p_command_id:command,p_create_generation:'4',p_expected_user_id:id},
  });
  const leave=buildProjectCommand(form({kind:'leave',project_id:id}));
  assert.ok(leave);
  assert.deepEqual(projectMutationRpc(leave,null,id),{
    name:'mutate_project_for_account_v1',
    args:{p_command:leave.p_command,p_command_id:command,p_create_generation:null,p_expected_user_id:id},
  });
  assert.equal(projectMutationRpc(create,null,id),null,'create requires its validated server generation');
  assert.equal(projectMutationRpc(create,'4','forged-user-id'),null,'expected account must be a valid server account ID');
  assert.equal(projectMutationRpc(leave,'4',id),null,'non-create mutations never carry a create generation');
});
test('project form account consistency is separate from the RPC payload',()=>{
  const first='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', second='11111111-2222-4333-8444-555555555555';
  const f=form();f.set('expected_account',first);
  assert.equal(matchesFormAccount(f,first),true);assert.equal(matchesFormAccount(f,second),false);
  assert.deepEqual(buildProjectCommand(f),{kind:'create',p_command:{kind:'create',title:'Test',description:'Description',visibility:'private'},p_command_id:command});
  f.append('expected_account',first);assert.equal(matchesFormAccount(f,first),false);
});
test('duplicates, file inputs, unsupported stages and empty identity/revision fail closed',()=>{
  for(const field of ['kind','command_id','title','description','visibility']){const f=form();f.append(field,'duplicate');assert.equal(buildProjectCommand(f),null);}
  const f=form();f.set('title',new Blob(['text']),'file.txt');assert.equal(buildProjectCommand(f),null);
  for(const project_id of ['', 'bad'])assert.equal(buildProjectCommand(form({kind:'leave',project_id})),null);
  for(const expected_revision of ['', '0','01','9223372036854775808'])assert.equal(buildProjectCommand(form({kind:'rotate_code',project_id:id,expected_revision})),null);
  assert.equal(buildProjectCommand(form({kind:'update',project_id:id,expected_revision:'1',title:'Test',description:'Text',visibility:'public',stage:'archived'})),null);
});
test('Unicode and control bounds and code normalization',()=>{
  const f=form();f.set('title','🛠'.repeat(160));assert.ok(buildProjectCommand(f));f.set('title','a'.repeat(161));assert.equal(buildProjectCommand(f),null);
  f.set('title','valid');f.set('description','a\0b');assert.equal(buildProjectCommand(f),null);
  assert.equal(buildProjectCommand(form({kind:'join',code:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'})).p_command.code,'A'.repeat(32));
  assert.equal(buildProjectCommand(form({kind:'join',code:'short'})),null);
});
test('mutations require exact response for their action',()=>{
  assert.equal(parseProjectAction({status:'saved',project_id:id,revision:'2'},'update').status,'saved');
  assert.equal(parseProjectAction({status:'requested',request_id:id},'join').status,'saved');
  assert.equal(parseProjectAction({status:'saved',project_id:null},'cancel').status,'saved');
  for(const value of [null,{}, {status:'saved',project_id:id}, {status:'saved',project_id:id,revision:'2',email:'private'}, {get status(){throw Error('getter');}}])assert.equal(parseProjectAction(value,'create').status,'error');
  assert.equal(parseProjectAction({status:'left'},'create').status,'error');
});
test('discovery rejects private, duplicate, unowned mine and malformed cursors',()=>{
  assert.equal(parseProjectList({items:[card()],cursor:null},'discover').status,'ready');
  assert.equal(parseProjectList({items:[card()],cursor:null},'mine').status,'unavailable');
  assert.equal(parseProjectList({items:[{...card(),visibility:'private'}],cursor:null},'discover').status,'unavailable');
  assert.equal(parseProjectList({items:[card(),card()],cursor:null},'discover').status,'unavailable');
  assert.equal(parseProjectList({items:[card()],cursor:{updated_at:time,id}},'discover').status,'unavailable');
});
test('detail forbids code, team or private profile disclosure to non-members',()=>{
  const value={project:card(),join_code:null,members:[],requests:[],pending_count:0};
  assert.equal(parseProjectDetail(value,id).status,'ready');
  assert.equal(parseProjectDetail({...value,join_code:'A'.repeat(32)},id).status,'unavailable');
  assert.equal(parseProjectDetail({...value,project:{...card(),email:'private'}},id).status,'unavailable');
  assert.equal(parseProjectDetail({...value,members:[{id,role:'lead',is_self:false,joined_at:time}]},id).status,'unavailable');
  assert.equal(parseProjectDetail(value,command).status,'unavailable');
});
test('creator detail requires bounded complete team projection and exact safe references',()=>{
  const value={project:{...card(),relation:'creator'},join_code:'A'.repeat(32),members:[{id,role:'lead',is_self:true,joined_at:time}],requests:[],pending_count:0};
  assert.equal(parseProjectDetail(value,id).status,'ready');
  assert.equal(parseProjectDetail({...value,members:[]},id).status,'unavailable');
  assert.equal(parseProjectDetail({...value,members:[{...value.members[0],name:'private'}]},id).status,'unavailable');
});
test('own requests redact private project identity atomically',()=>{
  const row={id,status:'pending',revision:'1',created_at:time,updated_at:time,project_id:null,project_title:null};
  assert.equal(parseOwnProjectRequests([row]).status,'ready');
  assert.equal(parseOwnProjectRequests([{...row,project_title:'private title'}]).status,'unavailable');
  assert.equal(parseOwnProjectRequests([row,row]).status,'unavailable');
});
