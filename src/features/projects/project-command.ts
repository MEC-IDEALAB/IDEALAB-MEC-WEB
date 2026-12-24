import { isProjectId, isProjectRevision, projectRecord, projectText } from './project-contract.ts';
import type { CreatePayload, PendingCreate, PendingCreateReadResult } from './pending-create.ts';
export type ProjectKind = 'create' | 'update' | 'rotate_code' | 'join' | 'decide' | 'cancel' | 'leave';
export type ProjectActionState = Readonly<{ status: 'idle' | 'saved' | 'error' | 'unresolved_create' | 'stale_create'; message: string; projectId?: string; revision?: string }>;
export type ProjectCreateIntent = Readonly<{commandId:string;projectId:string|null;payload:CreatePayload|null}>;
export type ProjectCreateIntentLookup = Readonly<{status:'unavailable'}|{status:'clear';generation:string}|{status:'unresolved';generation:string;intent:ProjectCreateIntent}>;
export type ProjectCreateAcknowledgement = Readonly<{status:'acknowledged'|'conflict'|'unavailable';projectId?:string|null}>;

/** A recovered server command must never be reused for a different creation. */
export function distinctProjectCommandId(previous:string|readonly string[],next:string):string {
  const previousIds=typeof previous==='string'?[previous]:previous;
  if(!isProjectId(next)||previousIds.includes(next))throw new Error('A fresh project command ID is required.');
  return next;
}

/** Reconcile browser journal states against the server-owned recovery intent. */
export function assessProjectCreateJournal(local:PendingCreateReadResult,intent:ProjectCreateIntent) {
  const pending:PendingCreate|null=local.status==='ready'||local.status==='conflict'?local.pending:null;
  const matches=!!pending&&pending.commandId===intent.commandId&&!!intent.payload
    &&JSON.stringify(pending.payload)===JSON.stringify(intent.payload);
  const olderLocal=pending&&!matches?pending:null;
  const ambiguous=local.status==='conflict'&&!olderLocal
    ||local.status==='marked'&&(local.markers.length!==1||local.markers[0]!==intent.commandId);
  const journalUnavailable=local.status==='unavailable'||ambiguous;
  const canAcknowledge=local.status==='empty'||local.status==='ready'&&matches
    ||local.status==='marked'&&!ambiguous;
  const staleMarkers=local.status==='conflict'||local.status==='marked'
    ?local.markers.filter(marker=>marker!==intent.commandId):[];
  return {
    olderLocal,
    journalUnavailable,
    canAcknowledge,
    staleMarkers,
    markers:local.status==='marked'||local.status==='conflict'?local.markers:[],
  };
}

function createPayload(value:unknown):CreatePayload|null {
  if(!projectRecord(value,['kind','title','description','visibility'])||value.kind!=='create'
    ||!projectText(value.title,160)||value.title!==value.title.trim()
    ||!projectText(value.description,4000,true)||value.description!==value.description.trim()
    ||(value.visibility!=='private'&&value.visibility!=='public'))return null;
  return {kind:'create',title:value.title,description:value.description,visibility:value.visibility};
}

/** An unavailable or malformed lookup must never be interpreted as a clear server slot. */
export function parseProjectCreateIntentLookup(value:unknown):ProjectCreateIntentLookup {
  try {
    if(projectRecord(value,['status','generation'])&&value.status==='clear'&&isProjectRevision(value.generation))return {status:'clear',generation:value.generation};
    if(!projectRecord(value,['status','command_id','project_id','payload','generation'])||value.status!=='unresolved'||!isProjectId(value.command_id)||!isProjectRevision(value.generation))return {status:'unavailable'};
    const projectId=value.project_id===null?null:isProjectId(value.project_id)?value.project_id:null;
    const payload=value.payload===null?null:createPayload(value.payload);
    if(value.project_id!==null&&!projectId||value.payload!==null&&!payload)return {status:'unavailable'};
    return {status:'unresolved',generation:value.generation,intent:{commandId:value.command_id,projectId,payload}};
  } catch {return {status:'unavailable'};}
}

export function parseProjectCreateAcknowledgement(value:unknown):ProjectCreateAcknowledgement {
  try {
    if(projectRecord(value,['status','project_id'])&&value.status==='acknowledged'
      &&(value.project_id===null||isProjectId(value.project_id)))return {status:'acknowledged',projectId:value.project_id};
    if(projectRecord(value,['status'])&&value.status==='conflict')return {status:'conflict'};
  } catch {/* Malformed responses stay unavailable. */}
  return {status:'unavailable'};
}
/** Missing or malformed receipts remain unresolved; they never establish failure. */
export function confirmedProjectCreateReceipt(value: unknown): string | null {
  try {
    return projectRecord(value,['status','project_id']) && value.status==='saved' && isProjectId(value.project_id) ? value.project_id : null;
  } catch { return null; }
}
const fields: Record<ProjectKind,string[]> = {create:['title','description','visibility'],update:['project_id','expected_revision','title','description','visibility','stage'],rotate_code:['project_id','expected_revision'],join:['code'],decide:['request_id','expected_revision','decision'],cancel:['request_id','expected_revision'],leave:['project_id']};
export function buildProjectCommand(form: FormData) {
  const kind=form.get('kind'), commandId=form.get('command_id');
  if(typeof kind!=='string' || !Object.hasOwn(fields,kind) || form.getAll('kind').length!==1 || form.getAll('command_id').length!==1 || !isProjectId(commandId)) return null;
  const command: Record<string,string>={kind};
  for(const field of fields[kind as ProjectKind]) {
    const value=form.get(field); if(typeof value!=='string' || form.getAll(field).length!==1) return null;
    command[field]=field==='code' ? value.replace(/[\s-]/gu,'').toUpperCase() : ['title','description'].includes(field) ? value.trim() : value;
  }
  if(('project_id' in command && !isProjectId(command.project_id)) || ('request_id' in command && !isProjectId(command.request_id)) || ('expected_revision' in command && !isProjectRevision(command.expected_revision))) return null;
  if(['create','update'].includes(kind) && (!projectText(command.title,160) || !projectText(command.description,4000,true) || !['public','private'].includes(command.visibility))) return null;
  if(kind==='update' && !['ideation','in_progress','completed','showcase'].includes(command.stage)) return null;
  if(kind==='join' && !/^[A-F0-9]{32}$/.test(command.code)) return null;
  if(kind==='decide' && !['approve','decline'].includes(command.decision)) return null;
  return {kind:kind as ProjectKind,p_command:command,p_command_id:commandId};
}
export type ProjectCommand = NonNullable<ReturnType<typeof buildProjectCommand>>;

/** Build the authenticated RPC call with the server-verified account binding. */
export function projectMutationRpc(input:ProjectCommand,createGeneration:unknown,expectedUserId:string) {
  if(!isProjectId(expectedUserId))return null;
  const generation=input.kind==='create'?createGeneration:null;
  if(input.kind==='create'&&!isProjectRevision(generation))return null;
  if(input.kind!=='create'&&createGeneration!==null)return null;
  return {
    name:'mutate_project_for_account_v1' as const,
    args:{
      p_command:input.p_command,
      p_command_id:input.p_command_id,
      p_create_generation:generation,
      p_expected_user_id:expectedUserId,
    },
  };
}

export function parseProjectAction(value: unknown, kind: ProjectKind): ProjectActionState {
  try {
    if(['create','update','rotate_code'].includes(kind) && projectRecord(value,['status','project_id','revision']) && value.status==='saved' && isProjectId(value.project_id) && isProjectRevision(value.revision))
      return {status:'saved',message:'Your project request was processed. Check the saved project details.',projectId:value.project_id,revision:value.revision};
    if(['decide','cancel'].includes(kind) && projectRecord(value,['status','project_id']) && value.status==='saved' && (isProjectId(value.project_id) || (kind==='cancel' && value.project_id===null)))
      return {status:'saved',message:'Your decision was recorded. The latest request status is shown on this page.'};
    if(kind==='join' && projectRecord(value,['status','request_id']) && value.status==='requested' && isProjectId(value.request_id))
      return {status:'saved',message:'Your request was recorded. Membership requires the creator’s approval.'};
    if(kind==='join' && projectRecord(value,['status','project_id']) && value.status==='already_member' && isProjectId(value.project_id))
      return {status:'saved',message:'You already belong to this project.',projectId:value.project_id};
    if(kind==='leave' && projectRecord(value,['status']) && value.status==='left') return {status:'saved',message:'Your leave request was processed. Check My projects for your current memberships.'};
    if(projectRecord(value,['status'])) {
      const messages: Record<string,string>={conflict:'This record or command changed. Review the saved version before trying again.',denied:'This action is not available to your account.',invalid:'Check the form fields and their limits.',request_unavailable:'We couldn’t create a request with that code. Check the code with the creator.',try_later:'Too many join-code attempts. Wait fifteen minutes before trying again.',creator_must_remain:'The creator must remain responsible for this project. Ownership transfer is not available here.',applicant_unavailable:'This request cannot be approved while the applicant is ineligible. No membership was granted.'};
      if(value.status==='unresolved_create'&&kind==='create')return {status:'unresolved_create',message:'An earlier project creation needs to be recovered before another can be saved.'};
      if(value.status==='stale_create'&&kind==='create')return {status:'stale_create',message:'Your project creation was submitted with an older recovery state. Check the latest project status before trying again.'};
      if(typeof value.status==='string' && Object.hasOwn(messages,value.status)) return {status:'error',message:messages[value.status]};
    }
  } catch { /* Malformed responses cannot claim success. */ }
  return {status:'error',message:'We couldn’t confirm this update. Check the saved project and requests before retrying the same action.'};
}
