export type ProjectAccountRecheckDecision='skip'|'defer'|'check';

export function planProjectAccountRecheck(input:{
  active:boolean;
  initialCheck:boolean;
  visible:boolean;
  inFlight:boolean;
  busy:boolean;
  deferred:boolean;
  lastCheckedAt:number;
  now:number;
  throttleMs?:number;
}):ProjectAccountRecheckDecision {
  if(!input.active||input.initialCheck||!input.visible)return 'skip';
  if(input.busy)return 'defer';
  if(input.inFlight)return 'skip';
  if(input.deferred||input.now-input.lastCheckedAt>=(input.throttleMs??700))return 'check';
  return 'skip';
}
