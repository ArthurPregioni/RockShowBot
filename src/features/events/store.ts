import {database,UserError} from "../../server/database.ts";
import {normalize,digest,todayInBrazil,type ShowEvent} from "../../core/bot.ts";
import {screenFinding} from "../radar/sources.ts";
import {concertNewsStatus} from '../../core/concert-evidence.ts';
import {canonicalCity,eventIdentity,preferredEvent,suppressReason,type StoredEvent} from "../../core/events.ts";

export async function reconcileEvents(){
  const db=database();
  const candidates=(await db.prepare("SELECT * FROM show_events WHERE status IN ('listed','reported','unverified')").all<StoredEvent>()).results;
  const all:StoredEvent[]=[];
  for(const event of candidates){
    if(event.status==='unverified'){
      const classification=concertNewsStatus(event.title,event.artist,event.country,event.source);
      if(!classification){await db.prepare("UPDATE show_events SET status='irrelevant',suppress_reason='Notícia sem evidência suficiente de show futuro deste artista neste país.' WHERE id=?").bind(event.id).run();continue;}
      if(classification==='reported'){await db.prepare("UPDATE show_events SET status='reported',suppress_reason='' WHERE id=?").bind(event.id).run();event.status='reported';}
    }
    all.push(event);
  }
  const dateGroups=new Map<string,StoredEvent[]>();
  for(const event of all)if(event.starts_at){const key=[normalize(event.artist),event.country,event.starts_at].join("|");const group=dateGroups.get(key)||[];group.push(event);dateGroups.set(key,group);}
  for(const group of dateGroups.values()){
    const cities=[...new Set(group.map(e=>canonicalCity(e.city,e.country)).filter(Boolean))];
    if(cities.length===1)for(const event of group)if(!event.city)event.city=group.find(e=>!!e.city)!.city;
  }
  const groups=new Map<string,StoredEvent[]>();
  for(const event of all){const key=eventIdentity(event);const group=groups.get(key)||[];group.push(event);groups.set(key,group);}
  const changes:D1PreparedStatement[]=[];
  for(const [key,group] of groups){
    const winner=preferredEvent(group),duplicates=group.filter(e=>e.id!==winner.id);
    const notified=group.some(e=>e.notified&&e.status===winner.status)?1:0;
    // The owner's "I'm going" mark follows the show to the row that survives the consolidation.
    const going=group.some(e=>e.going)?1:0;
    if(duplicates.length||winner.identity_key!==key||winner.notified!==notified||(winner.going||0)!==going){
      const statements=duplicates.map(e=>db.prepare("UPDATE show_events SET status='duplicate',identity_key=?,suppress_reason=? WHERE id=?").bind("duplicate:"+e.id,"Duplicata consolidada em "+winner.id,e.id));
      // An archived row can still hold this key after a normalisation change; the unique index would then reject the winner on every request.
      statements.push(db.prepare("UPDATE show_events SET identity_key='archived:'||id WHERE identity_key=? AND id<>? AND status NOT IN ('listed','reported','unverified')").bind(key,winner.id));
      statements.push(db.prepare("UPDATE show_events SET identity_key=?,city=?,notified=MAX(notified,?),going=MAX(going,?) WHERE id=?").bind(key,winner.city,notified,going,winner.id));
      changes.push(...statements);
    }
  }
  for(let offset=0;offset<changes.length;offset+=80)await db.batch(changes.slice(offset,offset+80));
  const active=(await db.prepare("SELECT * FROM show_events WHERE status IN ('listed','reported','unverified')").all<StoredEvent>()).results;
  const suppressed=active.flatMap(event=>{const reason=suppressReason(event,active);return reason?[db.prepare("UPDATE show_events SET status='superseded',suppress_reason=? WHERE id=? AND status IN ('unverified','reported')").bind(reason,event.id)]:[];});
  for(let offset=0;offset<suppressed.length;offset+=80)await db.batch(suppressed.slice(offset,offset+80));
}
// Marks or clears "I'm going" on one show; the dashboard lists marked shows first.
export async function markGoing(id:unknown,going:unknown){
  if(typeof id!=="string"||!id||typeof going!=="boolean")throw new UserError("Show inválido.");
  const result=await database().prepare("UPDATE show_events SET going=? WHERE id=? AND status IN ('listed','reported','unverified')").bind(going?1:0,id).run();
  if(!result.meta.changes)throw new UserError("Show não encontrado. Atualize a página.",404);
}
export async function visibleEvents(countries:string[],limit=300){
  await reconcileEvents();
  // The identity key starts with the normalised artist name, so an artist added again with another spelling keeps its events.
  return (await database().prepare("SELECT * FROM show_events WHERE status IN ('listed','reported','unverified') AND (starts_at='' OR starts_at>=?) AND country IN (SELECT value FROM json_each(?)) AND EXISTS (SELECT 1 FROM watch_artists a WHERE substr(show_events.identity_key,1,length(a.normalized)+1)=a.normalized||'|') ORDER BY going DESC,CASE WHEN status='listed' THEN 0 ELSE 1 END,CASE WHEN starts_at='' THEN 1 ELSE 0 END,starts_at,artist LIMIT ?").bind(todayInBrazil(),JSON.stringify(countries),Math.min(10000,Math.max(1,limit))).all<StoredEvent>()).results;
}
export async function storeEvents(input:ShowEvent[],artists:{name:string;normalized:string}[],countries:string[]){
  if(!Array.isArray(input)||input.length>100)throw new UserError("Envie até 100 eventos por vez.");
  await reconcileEvents();let added=0;
  for(const event of input){
    if(!event||typeof event.artist!=="string"||typeof event.title!=="string"||typeof event.url!=="string")continue;
    const artist=artists.find(a=>a.normalized===normalize(event.artist));if(!artist||!countries.includes(event.country))continue;
    const finding=screenFinding(event,artist.name);if("refused" in finding)continue;
    const {status,date,url:link}=finding;
    const published=typeof event.publishedAt==="string"&&/^\d{4}-\d{2}-\d{2}/.test(event.publishedAt)&&!Number.isNaN(Date.parse(event.publishedAt))?new Date(event.publishedAt).toISOString():"";
    const incoming:StoredEvent={id:"",artist:artist.name,title:finding.title,country:event.country,city:String(event.city||"").slice(0,160),starts_at:date,url:link,source:String(event.source||new URL(link).hostname).slice(0,200),status,notified:0,published_at:published};
    const db=database();let key=eventIdentity(incoming);
    let existing=await db.prepare("SELECT * FROM show_events WHERE identity_key=?").bind(key).first<StoredEvent>();
    if(!existing&&date){
      const nearby=(await db.prepare("SELECT * FROM show_events WHERE artist=? AND country=? AND starts_at=? AND status IN ('listed','reported','unverified')").bind(artist.name,event.country,date).all<StoredEvent>()).results;
      const matches=nearby.filter(e=>!e.city||!incoming.city||canonicalCity(e.city,e.country)===canonicalCity(incoming.city,incoming.country));
      if(matches.length===1){existing=matches[0];if(!incoming.city)incoming.city=existing.city;key=eventIdentity(incoming);}
    }
    if(existing){
      // A confirmed show cannot be downgraded by a later news result; source/title changes do not re-arm notifications.
      const upgrade=existing.status!=="listed"&&status==="listed";
      const keep=existing.status==="listed"&&status!=="listed"||existing.status==="reported"&&status==="unverified";
      const archived=["superseded","duplicate"].includes(existing.status)&&status!=="listed";
      if(!keep&&!archived)await db.prepare("UPDATE show_events SET artist=?,identity_key=?,title=?,city=?,url=?,source=?,status=?,published_at=CASE WHEN ?<>'' THEN ? ELSE published_at END,suppress_reason='',notified=CASE WHEN ? THEN 0 ELSE notified END WHERE id=?")
        .bind(artist.name,key,incoming.title,incoming.city,link,incoming.source,status,published,published,upgrade&&existing.status!=="reported"?1:0,existing.id).run();
      else if(published)await db.prepare("UPDATE show_events SET published_at=? WHERE id=? AND published_at=''").bind(published,existing.id).run();
      if(upgrade)added++;
    }else{
      const active=(await db.prepare("SELECT * FROM show_events WHERE artist=? AND country=? AND status='listed'").bind(artist.name,event.country).all<StoredEvent>()).results;
      const reason=suppressReason(incoming,active);incoming.status=reason?"superseded":status;
      const result=await db.prepare("INSERT OR IGNORE INTO show_events(id,artist,title,country,city,starts_at,url,source,status,identity_key,published_at,suppress_reason) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
        .bind(await digest(key),artist.name,incoming.title,event.country,incoming.city,date,link,incoming.source,incoming.status,key,published,reason).run();
      if(!reason)added+=result.meta.changes;
    }
  }
  await reconcileEvents();return added;
}
