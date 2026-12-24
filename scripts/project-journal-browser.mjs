import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {chromium} from 'playwright';
import ts from 'typescript';

// Runs the actual journal source in Chromium with isolated synthetic data.
const compile=source=>ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText
  .replace(/^import .*;\s*$/gm,'').replace(/^export \{\};\s*$/gm,'').replace(/^export /gm,'');
const contract=compile(await readFile('src/features/projects/project-contract.ts','utf8'));
const journal=compile(await readFile('src/features/projects/pending-create.ts','utf8'));
const script=`${contract}\n${journal}\nwindow.journal={readPendingCreate,preparePendingCreate,markPendingCreate,canSendProjectCreate,sameProjectJournalSnapshot,clearConfirmedCreate,discardReviewedLocalCreate,clearReviewedStaleProjectMarkers,clearReviewedLocalProjectJournal,withProjectJournalLock,projectMarkers};`;
const server=createServer((_,res)=>{res.writeHead(200,{'content-type':'text/html'});res.end('<!doctype html><title>Journal test</title>');});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const browser=await chromium.launch({headless:true});
try {
  const context=await browser.newContext(),a=await context.newPage(),b=await context.newPage();
  for(const page of [a,b]){await page.goto(`http://127.0.0.1:${server.address().port}`);await page.addScriptTag({content:script});}
  const actor='11111111-1111-4111-8111-111111111111',other='22222222-2222-4222-8222-222222222222',old='33333333-3333-4333-8333-333333333333',fresh='44444444-4444-4444-8444-444444444444';
  const sending=a.evaluate(actor=>window.journal.withProjectJournalLock(actor,'validation',async()=>{
    localStorage.setItem('project-journal-lock-order','send-started');
    await new Promise(resolve=>setTimeout(resolve,250));
    localStorage.setItem('project-journal-lock-order','send-finished');return 'sent';
  }),actor);
  await a.waitForFunction(()=>localStorage.getItem('project-journal-lock-order')==='send-started');
  const cleanup=b.evaluate(actor=>window.journal.withProjectJournalLock(actor,'validation',async()=>localStorage.getItem('project-journal-lock-order')),actor);
  const [sendResult,cleanupResult]=await Promise.all([sending,cleanup]);
  assert.deepEqual(sendResult,{status:'acquired',value:'sent'});
  assert.deepEqual(cleanupResult,{status:'acquired',value:'send-finished'},'reviewed cleanup waits until the in-flight send leaves the account lock');
  const payload={kind:'create',title:'Synthetic idea',description:'Synthetic details',visibility:'private'};
  const prepare=(page,accountId,commandId,data=payload)=>page.evaluate(({accountId,commandId,data})=>window.journal.preparePendingCreate(accountId,commandId,data),{accountId,commandId,data});
  const read=(page,accountId)=>page.evaluate(id=>window.journal.readPendingCreate(id),accountId);
  const raceAccount='77777777-7777-4777-8777-777777777777',raceCommand='88888888-8888-4888-8888-888888888888';
  const staleRetry=await prepare(a,raceAccount,raceCommand);
  assert.equal(await a.evaluate(item=>window.journal.markPendingCreate(item),staleRetry.pending),true);
  const staleSnapshot=await read(b,raceAccount);
  const reviewedClear=a.evaluate(({account,command})=>window.journal.withProjectJournalLock(account,'validation',async()=>{
    localStorage.setItem('project-journal-race','clear-started');
    await new Promise(resolve=>setTimeout(resolve,200));
    return window.journal.clearReviewedLocalProjectJournal(account,command,[command]);
  }),{account:raceAccount,command:raceCommand});
  await a.waitForFunction(()=>localStorage.getItem('project-journal-race')==='clear-started');
  const delayedRetry=b.evaluate(({account,snapshot})=>window.journal.withProjectJournalLock(account,'validation',async()=>{
    const current=await window.journal.readPendingCreate(account);
    return window.journal.canSendProjectCreate(snapshot.pending,current,true);
  }),{account:raceAccount,snapshot:staleSnapshot});
  const [reviewedClearResult,delayedRetryAllowed]=await Promise.all([reviewedClear,delayedRetry]);
  assert.deepEqual(reviewedClearResult,{status:'acquired',value:true});
  assert.equal(delayedRetryAllowed.value,false,'a delayed retry cannot submit a payload after reviewed cleanup removed its durable row');
  assert.equal((await read(a,actor)).status,'empty');
  const first=await prepare(a,actor,old);assert.equal(first.status,'ready');
  const competing=await prepare(b,actor,fresh,{...payload,title:'Different idea'});
  assert.equal(competing.pending.commandId,old);assert.deepEqual(competing.pending.payload,payload);
  assert.equal((await read(b,other)).status,'empty');
  assert.equal(await a.evaluate(item=>window.journal.markPendingCreate(item),first.pending),true);
  await b.reload();await b.addScriptTag({content:script});assert.equal((await read(b,actor)).pending.commandId,old);
  assert.equal(await a.evaluate(({actor,old})=>window.journal.clearConfirmedCreate(actor,old),{actor,old}),true);
  assert.equal((await prepare(a,actor,fresh)).pending.commandId,fresh);
  // A stale tab can recreate the old marker after a newer journal is stored.
  assert.equal(await b.evaluate(item=>window.journal.markPendingCreate(item),first.pending),true);
  const staleMarker=await read(a,actor);
  assert.equal(staleMarker.status,'conflict');
  assert.equal(staleMarker.pending.commandId,fresh,'a conflicting marker must keep the readable payload available for review');
  assert.equal(await a.evaluate(({actor,old})=>window.journal.clearConfirmedCreate(actor,old),{actor,old}),true);
  assert.equal((await read(a,actor)).pending.commandId,fresh);
  assert.equal(await a.evaluate(({actor,old})=>window.journal.clearConfirmedCreate(actor,old),{actor,old}),false);
  assert.equal(await a.evaluate(({actor,fresh})=>window.journal.clearConfirmedCreate(actor,fresh),{actor,fresh}),true);
  assert.equal((await read(a,actor)).status,'empty');
  const [raceA,raceB]=await Promise.all([prepare(a,actor,old),prepare(b,actor,fresh,{...payload,title:'Other idea'})]);
  assert.equal(raceA.pending.commandId,raceB.pending.commandId);
  const winner=raceA.pending;assert.equal(await a.evaluate(item=>window.journal.markPendingCreate(item),winner),true);
  await a.evaluate(id=>new Promise((resolve,reject)=>{const req=indexedDB.open('idealab-mec-validation-project-create-v1',1);req.onsuccess=()=>{const db=req.result,tx=db.transaction('pending','readwrite');tx.objectStore('pending').delete(id);tx.oncomplete=()=>{db.close();resolve();};tx.onerror=()=>reject(tx.error);};req.onerror=()=>reject(req.error);}),actor);
  const markerOnly=await read(b,actor);
  assert.equal(markerOnly.status,'marked','a marker with no IndexedDB row is distinguishable from a hidden row');
  assert.deepEqual(markerOnly.markers,[winner.commandId]);
  assert.deepEqual(await b.evaluate(id=>window.journal.projectMarkers(id),actor),[winner.commandId]);
  assert.equal(await b.evaluate(({actor,command})=>window.journal.clearConfirmedCreate(actor,command),{actor,command:winner.commandId}),true);
  assert.equal((await read(a,actor)).status,'empty');
  const guarded=await prepare(a,actor,old);
  assert.equal(await a.evaluate(item=>{const original=Storage.prototype.setItem;try{Storage.prototype.setItem=()=>{throw new Error('denied');};return window.journal.markPendingCreate(item);}finally{Storage.prototype.setItem=original;}},guarded.pending),false);
  assert.equal((await read(a,actor)).pending.commandId,old);
  assert.equal(await a.evaluate(({actor,old})=>window.journal.clearConfirmedCreate(actor,old),{actor,old}),true);
  assert.equal(await b.evaluate(async id=>{Object.defineProperty(window,'indexedDB',{value:{open(){throw new Error('denied');}},configurable:true});return (await window.journal.readPendingCreate(id)).status;},actor),'unavailable');
  const reviewed=await prepare(a,actor,old);
  assert.equal(await a.evaluate(item=>window.journal.markPendingCreate(item),reviewed.pending),true);
  assert.equal(await a.evaluate(({actor,reviewed,fresh})=>window.journal.discardReviewedLocalCreate({...reviewed,commandId:fresh}),{actor,reviewed:reviewed.pending,fresh}),false,
    'reviewed local cleanup cannot remove a different command');
  assert.equal((await read(a,actor)).pending.commandId,old);
  assert.equal(await a.evaluate(async reviewed=>{const remove=Storage.prototype.removeItem;Storage.prototype.removeItem=()=>{throw new Error('storage denied');};try{return await window.journal.discardReviewedLocalCreate(reviewed);}finally{Storage.prototype.removeItem=remove;}},reviewed.pending),false,
    'failed marker cleanup keeps the saved payload available');
  assert.equal((await read(a,actor)).pending.commandId,old);
  assert.equal(await a.evaluate(reviewed=>window.journal.discardReviewedLocalCreate(reviewed),reviewed.pending),true,
    'reviewed cleanup removes only the exact browser retry note');
  assert.equal((await read(a,actor)).status,'empty');
  const reviewedBeforeChange=await prepare(a,actor,old,{...payload,title:'Reviewed title'});
  assert.equal(await a.evaluate(item=>window.journal.markPendingCreate(item),reviewedBeforeChange.pending),true);
  const displayedNote=await read(a,actor);
  await a.evaluate(({account,command,data})=>new Promise((resolve,reject)=>{
    const request=indexedDB.open('idealab-mec-validation-project-create-v1',1);
    request.onsuccess=()=>{const db=request.result,tx=db.transaction('pending','readwrite');tx.objectStore('pending').put({accountId:account,commandId:command,payload:data});
      tx.oncomplete=()=>{db.close();resolve();};tx.onerror=()=>reject(tx.error);};request.onerror=()=>reject(request.error);
  }),{account:actor,command:old,data:{...payload,title:'Changed after review'}});
  assert.equal(await a.evaluate(reviewed=>window.journal.discardReviewedLocalCreate(reviewed),displayedNote.pending),false,
    'reviewed cleanup preserves a same-command note whose payload changed after display');
  const changedNote=await read(a,actor);
  assert.equal(changedNote.pending.payload.title,'Changed after review');
  assert.equal(await a.evaluate(reviewed=>window.journal.discardReviewedLocalCreate(reviewed),changedNote.pending),true,
    'the changed note can be removed after the updated contents are reviewed');
  assert.equal((await read(a,actor)).status,'empty');
  const markerless=await prepare(a,actor,fresh);
  assert.equal((await read(a,actor)).status,'ready','a saved row remains reviewable when marker creation never completed');
  assert.equal(await a.evaluate(reviewed=>window.journal.discardReviewedLocalCreate(reviewed),markerless.pending),true,
    'reviewed cleanup can remove the exact readable row when its marker is absent');
  assert.equal((await read(a,actor)).status,'empty');
  // A valid older row plus the server command's marker is surfaced for review.
  const conflicting=await prepare(a,actor,old,{...payload,title:'Older local idea'});
  assert.equal(await a.evaluate(item=>window.journal.markPendingCreate(item),conflicting.pending),true);
  await a.evaluate(({actor,fresh})=>localStorage.setItem(`idealab-mec:validation-project-create:v1:${actor}:${fresh}`,'1'),{actor,fresh});
  const conflict=await read(a,actor);
  assert.equal(conflict.status,'conflict');
  assert.equal(conflict.pending.commandId,old);
  assert.deepEqual([...conflict.markers].sort(),[old,fresh].sort());
  assert.equal(await a.evaluate(({reviewed,fresh})=>window.journal.discardReviewedLocalCreate(reviewed,'validation',fresh),{reviewed:conflict.pending,fresh}),true,
    'reviewed cleanup can remove the conflicting row while preserving the current server-intent marker');
  const afterReview=await read(a,actor);
  assert.equal(afterReview.status,'marked');
  assert.deepEqual(afterReview.markers,[fresh]);
  assert.equal(await a.evaluate(({actor,fresh})=>window.journal.clearConfirmedCreate(actor,fresh),{actor,fresh}),true);
  assert.equal((await read(a,actor)).status,'empty');
  const matchingRow=await prepare(a,actor,old);
  assert.equal(await a.evaluate(item=>window.journal.markPendingCreate(item),matchingRow.pending),true);
  const stale='55555555-5555-4555-8555-555555555555';
  await a.evaluate(({actor,stale})=>localStorage.setItem(`idealab-mec:validation-project-create:v1:${actor}:${stale}`,'1'),{actor,stale});
  const staleConflict=await read(a,actor);
  assert.equal(staleConflict.status,'conflict');
  assert.equal(await a.evaluate(({actor,stale,old,markers})=>window.journal.clearReviewedStaleProjectMarkers(actor,old,markers),{actor,stale,old,markers:staleConflict.markers}),true,
    'reviewed stale markers can be cleared while preserving the active server marker and payload');
  assert.equal((await read(a,actor)).status,'ready');
  assert.equal(await a.evaluate(({actor,old,markers})=>window.journal.clearReviewedLocalProjectJournal(actor,old,markers),{actor,old,markers:[old]}),true,
    'after the server slot is clear, an exact reviewed row and its marker can be removed');
  const orphanMarker='66666666-6666-4666-8666-666666666666';
  await a.evaluate(({actor,orphanMarker})=>localStorage.setItem(`idealab-mec:validation-project-create:v1:${actor}:${orphanMarker}`,'1'),{actor,orphanMarker});
  assert.equal((await read(a,actor)).status,'marked');
  assert.equal(await a.evaluate(({actor,orphanMarker})=>window.journal.clearReviewedStaleProjectMarkers(actor,null,[orphanMarker]),{actor,orphanMarker}),true,
    'a reviewed marker-only journal can be cleared after the server slot is checked');
  assert.equal((await read(a,actor)).status,'empty');
  const reviewedConflict=await prepare(a,actor,old,{...payload,title:'Reviewed idea'});
  assert.equal(await a.evaluate(item=>window.journal.markPendingCreate(item),reviewedConflict.pending),true);
  const reviewedExtra='77777777-7777-4777-8777-777777777777';
  await a.evaluate(({actor,reviewedExtra})=>localStorage.setItem(`idealab-mec:validation-project-create:v1:${actor}:${reviewedExtra}`,'1'),{actor,reviewedExtra});
  const reviewedSnapshot=await read(a,actor);assert.equal(reviewedSnapshot.status,'conflict');
  assert.equal(await a.evaluate(({actor,old,markers})=>window.journal.clearReviewedLocalProjectJournal(actor,old,markers),{actor,old,markers:reviewedSnapshot.markers}),true);
  assert.equal((await read(a,actor)).status,'empty','reviewed conflict cleanup should leave the journal empty');
  const newer=await prepare(a,actor,fresh,{...payload,title:'Newer idea'});
  assert.equal(newer.status,'ready',`new journal fixture should be writable; got ${newer.status}`);
  assert.equal(await a.evaluate(item=>window.journal.markPendingCreate(item),newer.pending),true);
  const newerSnapshot=await read(a,actor);assert.equal(newerSnapshot.status,'ready');
  assert.equal(await a.evaluate(({reviewedSnapshot,newerSnapshot})=>window.journal.sameProjectJournalSnapshot(reviewedSnapshot,newerSnapshot),{reviewedSnapshot,newerSnapshot}),false,
    'a confirmation of the replaced conflict snapshot cannot authorize clearing a newer journal');
  assert.equal(await a.evaluate(({actor,old,markers})=>window.journal.clearReviewedLocalProjectJournal(actor,old,markers),{actor,old,markers:reviewedSnapshot.markers}),false,
    'exact reviewed cleanup refuses the newer row and markers');
  assert.equal((await read(a,actor)).pending.payload.title,'Newer idea');
  assert.equal(await a.evaluate(({actor,fresh})=>window.journal.clearReviewedLocalProjectJournal(actor,fresh,[fresh]),{actor,fresh}),true);
  assert.equal((await read(a,actor)).status,'empty');
  const failedCallback=await a.evaluate(actor=>window.journal.withProjectJournalLock(actor,'validation',async()=>{throw new Error('synthetic callback error');}),actor);
  assert.deepEqual(failedCallback,{status:'callback_failed'},'callback failure after acquiring the lock is distinct from unavailable cross-tab locking');
  assert.equal((await read(a,actor)).status,'empty');
  const preview=await a.evaluate(({actor,old,payload})=>window.journal.preparePendingCreate(actor,old,payload,'preview'),{actor,old,payload});
  assert.equal(preview.status,'ready');assert.equal((await read(a,actor)).status,'empty');
  assert.equal(await a.evaluate(({actor,old})=>window.journal.clearConfirmedCreate(actor,old,'preview'),{actor,old}),true);
  await context.close();
  console.log('PASS: real Chromium journal reload, concurrent tabs, account separation, missing journal, storage denial, stale-marker recovery, explicit reviewed-note cleanup and uncertain callback classification. No real account or server mutation tested.');
} finally {await browser.close();await new Promise(resolve=>server.close(resolve));}
