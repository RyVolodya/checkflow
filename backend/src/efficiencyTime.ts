// Use the viewer's IANA zone for calendar boundaries, but retain real UTC instants.
export function validEfficiencyZone(value: unknown): string {
  const fallback=Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  if(typeof value !== 'string' || value.length>100) return fallback;
  try { return new Intl.DateTimeFormat('en-GB',{timeZone:value}).resolvedOptions().timeZone; }
  catch { return fallback; }
}
export function rangeForPeriod(period:string,anchorText:string|undefined,timeZone:string,now=new Date()){
  const formatter=new Intl.DateTimeFormat('en-GB',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
  const civil=(date:Date)=>{const p=Object.fromEntries(formatter.formatToParts(date).map(p=>[p.type,p.value]));return Date.UTC(+p.year,+p.month-1,+p.day,+p.hour,+p.minute,+p.second);};
  const midnight=(date:Date)=>{const desired=date.getTime();let t=desired;for(let i=0;i<6;i++){const diff=desired-civil(new Date(t));if(!diff)break;t+=diff;}return t;};
  if(anchorText && !/^\d{4}-\d{2}-\d{2}$/.test(anchorText))return null;
  const startCivil=anchorText?new Date(anchorText+'T00:00:00Z'):new Date(civil(now));
  if(!Number.isFinite(startCivil.getTime()) || (anchorText && startCivil.toISOString().slice(0,10)!==anchorText))return null;
  startCivil.setUTCHours(0,0,0,0);
  if(period==='week')startCivil.setUTCDate(startCivil.getUTCDate()-(startCivil.getUTCDay()+6)%7);
  else if(period==='month')startCivil.setUTCDate(1);
  else if(period==='year')startCivil.setUTCMonth(0,1);
  const endCivil=new Date(startCivil);
  if(period==='day')endCivil.setUTCDate(endCivil.getUTCDate()+1);
  else if(period==='week')endCivil.setUTCDate(endCivil.getUTCDate()+7);
  else if(period==='year')endCivil.setUTCFullYear(endCivil.getUTCFullYear()+1);
  else endCivil.setUTCMonth(endCivil.getUTCMonth()+1);
  const start=new Date(midnight(startCivil)),end=new Date(midnight(endCivil));
  const boundaries=[start.getTime()];
  if(period==='day') {for(let t=start.getTime()+600000;t<end.getTime();t+=600000)boundaries.push(t);}
  else {const cursor=new Date(startCivil);while(true){if(period==='year')cursor.setUTCMonth(cursor.getUTCMonth()+1);else cursor.setUTCDate(cursor.getUTCDate()+1);if(cursor>=endCivil)break;const t=midnight(cursor);if(t>boundaries[boundaries.length-1]&&t<end.getTime())boundaries.push(t);}}
  boundaries.push(end.getTime());return {start,end,boundaries};
}
