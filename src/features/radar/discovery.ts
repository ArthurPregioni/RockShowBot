import {normalize,namesArtist,upcomingDate,COUNTRY_NAMES,type ShowEvent} from "../../core/bot.ts";
import {officialURL,sourcesForCountries,type RadarSource} from "./sources.ts";

const array = <T,>(value:T|T[]|null|undefined):T[] => value==null?[]:Array.isArray(value)?value:[value];
const record = (value:unknown):Record<string,unknown> => value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:{};
// Pages come from third parties, up to 2 MB. These helpers stay linear on unclosed tags, where the
// single-regex forms (<tag ...>lazy body</tag>, <[^>]*>) restarted a full scan at every opening.
function* elements(html:string,name:string,wanted:RegExp) {
  const open=new RegExp(`<${name}\\b`,"gi"),close=new RegExp(`</${name}>`,"gi");
  for(let start=open.exec(html);start;start=open.exec(html)) {
    const end=html.indexOf(">",start.index);if(end<0)return;
    const tag=html.slice(start.index,end+1);open.lastIndex=end+1;
    if(!wanted.test(tag))continue;
    close.lastIndex=end+1;const closing=close.exec(html);if(!closing)return;
    open.lastIndex=close.lastIndex;
    yield {tag,body:html.slice(end+1,closing.index)};
  }
}
function text(value:string) {
  return value.replace(/<[^<>]*>/g," ").replace(/&(?:amp|quot|apos|lt|gt|#(\d+)|#x([\da-f]+));/gi,(match,decimal,hex)=>{
    if(decimal||hex){const code=parseInt(decimal||hex,decimal?10:16);return code<=0x10ffff?String.fromCodePoint(code):"";}
    return ({"&amp;":"&","&quot;":'"',"&apos;":"'","&lt;":"<","&gt;":">"} as Record<string,string>)[match.toLowerCase()]||"";
  }).replace(/\s+/g," ").trim();
}
function matches(value:string,artist:string) {return (` ${normalize(value)} `).includes(` ${normalize(artist)} `);}
function countryCode(value:unknown) {
  const name=String(typeof value==="string"?value:record(value).name||record(value).identifier||"");
  const aliases:Record<string,string>={brazil:"BR",bolivia:"BO",colombia:"CO",ecuador:"EC",peru:"PE",paraguay:"PY",uruguay:"UY",venezuela:"VE",guyana:"GY",suriname:"SR"};
  return /^[A-Z]{2}$/.test(name)?name:aliases[normalize(name)]||Object.entries(COUNTRY_NAMES).find(([,label])=>normalize(label)===normalize(name))?.[0]||"";
}
export type SourcePage = {events:ShowEvent[];candidates:{artist:string;url:string;title:string}[]};
// Primavera publishes its confirmed daily lineup as serialized page data, not JSON-LD.
// The edition year comes from the lineup's eventSlug and the day/month from that same
// lineup block. Never infer a performance day from a multi-day festival's date range.
export function primaveraLineupPage(html:string,pageURL:string,source:RadarSource,artists:string[],today?:string):ShowEvent[] {
  if(source.id!=="primavera-sp")return [];
  const script=html.match(/window\.__INITIAL_DATA__\s*=\s*(\{[\s\S]*?\})\s*<\/script>/)?.[1];
  if(!script)return [];
  let data:unknown;try{data=JSON.parse(script);}catch{return [];}
  const city="São Paulo",country="BR",slugCity="sao-paulo";
  const months:Record<string,string>={jan:"01",ene:"01",feb:"02",fev:"02",mar:"03",apr:"04",abr:"04",may:"05",mai:"05",jun:"06",jul:"07",aug:"08",ago:"08",sep:"09",set:"09",oct:"10",out:"10",nov:"11",dec:"12",dez:"12",dic:"12"};
  const found:ShowEvent[]=[],seen=new Set<string>();let visited=0;
  function walk(input:unknown,depth=0) {
    if(!input||typeof input!=="object"||depth>16||visited++>20000)return;
    if(Array.isArray(input)){input.forEach(item=>walk(item,depth+1));return;}
    const value=record(input);
    if(value.type==="LineupList"&&typeof value.eventSlug==="string") {
      const edition=value.eventSlug.match(new RegExp(`^primavera-sound-(20\\d{2})-${slugCity}$`));
      if(edition)for(const block of array(value.blocks)) {
        const item=record(block),title=record(item.title);
        const label=String(title.en||title.es||title.pt||"");
        const dateParts=normalize(label).match(/\b(\d{1,2})\s+(jan|ene|feb|fev|mar|apr|abr|may|mai|jun|jul|aug|ago|sep|set|oct|out|nov|dec|dez|dic)\w*\b/);
        if(!dateParts)continue;
        const date=`${edition[1]}-${months[dateParts[2]]}-${dateParts[1].padStart(2,"0")}`;
        if(!upcomingDate(date,today))continue;
        for(const performer of array(item.artists)) {
          const name=String(record(performer).artistName||"");
          const artist=artists.find(candidate=>normalize(candidate)===normalize(name));
          if(!artist||seen.has(artist+"|"+date))continue;
          seen.add(artist+"|"+date);
          found.push({artist,title:`${artist} no Primavera Sound ${city} ${edition[1]}`,country,city,startsAt:date,url:pageURL,source:source.name,status:"listed"});
        }
      }
    }
    for(const nested of Object.values(value))if(typeof nested==="object")walk(nested,depth+1);
  }
  walk(data);return found;
}
// Live Nation's artist pages publish individual dated cards without JSON-LD.
// Read only cards inside the official artist-event list; the tour heading itself
// is not evidence that any particular date belongs to an artist.
export function liveNationArtistPage(html:string,pageURL:string,source:RadarSource,artists:string[],today?:string):ShowEvent[] {
  if(source.id!=="live-nation-br")return [];
  const list=[...elements(html,"ul",/data-testid\s*=\s*["']aedp-events-list["']/i)][0];
  if(!list)return [];
  const found:ShowEvent[]=[];
  for(const card of elements(list.body,"li",/data-testid\s*=\s*["']aedp-event["']/i)) {
    const link=[...elements(card.body,"a",/\bhref\s*=/i)][0];
    const time=[...elements(card.body,"time",/\bdatetime\s*=/i)][0];
    const heading=[...elements(card.body,"h4",/data-testid\s*=\s*["']aedp-event-information-block-venuedetails["']/i)][0];
    const place=[...elements(card.body,"h3",/data-testid\s*=\s*["']aedp-event-information-block-venuedetails["']/i)][0];
    const date=time?.tag.match(/\bdatetime\s*=\s*["'](\d{4}-\d{2}-\d{2})/i)?.[1];
    const url=link&&officialURL(link.tag.match(/\bhref\s*=\s*["']([^"']+)/i)?.[1]||"",pageURL);
    const title=heading&&text(heading.body),city=place&&text(place.body.split(/<span\b/i)[0]);
    if(!date||!upcomingDate(date,today)||!url||!title||!city)continue;
    for(const artist of artists) {
      // A tour can be called "Take Cover" without being a cover act. The
      // artist-specific official card bills the exact name before the colon.
      const [head,remainder]=title.split(":",2),subject=normalize(remainder||"");
      const exactTour=normalize(head)===normalize(artist)&&!!remainder&&!/^(?:a |uma )?(?:tribute|tributo|homenagem|cover band)\b/.test(subject);
      if(namesArtist(title,artist)||exactTour)found.push({artist,title,country:"BR",city,startsAt:date,url,source:source.name,status:"listed"});
    }
  }
  return found;
}
export function officialPage(html:string,pageURL:string,source:RadarSource,artists:string[],countries:string[],today?:string):SourcePage {
  const events:ShowEvent[]=[],candidates:SourcePage["candidates"]=[];
  const objects:Record<string,unknown>[]=[];
  function walk(input:unknown,depth=0) {
    if(!input||typeof input!=="object"||depth>16||objects.length>=1000)return;
    const value=record(input);
    if(Array.isArray(input)){input.forEach(item=>walk(item,depth+1));return;}
    if(array(value["@type"]).some(type=>/^(?:https?:\/\/schema.org\/)?(?:MusicEvent|Event|Festival)$/.test(String(type))))objects.push(value);
    for(const nested of Object.values(value))if(typeof nested==="object")walk(nested,depth+1);
  }
  for(const script of elements(html,"script",/type\s*=\s*["']application\/ld\+json["']/i)){
    try{walk(JSON.parse(script.body));}catch{/* A malformed block must not discard valid independent blocks. */}
  }
  for(const event of objects) {
    if(typeof event.name!=="string"||typeof event.startDate!=="string"||!upcomingDate(event.startDate,today))continue;
    if(event.eventStatus&&!/\/(EventScheduled|EventRescheduled)$/.test(String(event.eventStatus))&&!["EventScheduled","EventRescheduled"].includes(String(event.eventStatus)))continue;
    if(String(event.eventAttendanceMode||"").includes("OnlineEventAttendanceMode"))continue;
    // Festival ranges do not establish the artist's performance date.
    if(event.endDate&&String(event.endDate).slice(0,10)!==event.startDate.slice(0,10))continue;
    const title=text(event.name);
    const places=array(event.location).map(record).filter(place=>place.address);
    for(const place of places) {
      const country=countryCode(record(place.address).addressCountry);
      if(!countries.includes(country)||!source.countries.includes(country))continue;
      const url=officialURL(String(event.url||event["@id"]||pageURL),pageURL);
      if(!url)continue;
      const performers=array(event.performer||event.performers).map(item=>typeof item==="string"?item:String(record(item).name||""));
      for(const artist of artists) {
        // Without a performer list the event name has to bill the artist; a name that merely starts with it is another event.
        if(performers.length?!performers.some(name=>normalize(name)===normalize(artist)):!namesArtist(title,artist))continue;
        events.push({artist,title,country,city:String(record(place.address).addressLocality||""),startsAt:event.startDate.slice(0,10),url,source:source.name,status:"listed"});
      }
    }
  }
  const href=/^[\s\S]*\bhref\s*=\s*["']([^"']+)["']/i;
  for(const link of elements(html,"a",href)) {
    const url=officialURL(text(link.tag.match(href)![1]),pageURL);
    if(!url||url===pageURL||/\.(?:jpg|jpeg|png|webp|svg|pdf|zip)(?:\?|$)/i.test(url))continue;
    const attrs=[...(link.tag+link.body).matchAll(/\b(?:alt|title|aria-label)\s*=\s*["']([^"']+)["']/gi)].map(item=>item[1]).join(" ");
    const title=text(link.body+" "+attrs).slice(0,2000);
    for(const artist of artists)if(matches(title,artist)&&!candidates.some(item=>item.artist===artist&&item.url===url))candidates.push({artist,url,title:title.slice(0,400)});
    if(candidates.length>=100)break;
  }
  return {events,candidates};
}
export function fleschItems(xml:string,artists:string[],countries:string[]):ShowEvent[] {
  if(!countries.includes("BR"))return [];
  const found:ShowEvent[]=[];
  for(const entry of xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/g)) {
    const title=text((entry[1].match(/<title>([\s\S]*?)<\/title>/)||[])[1]||"");
    const id=(entry[1].match(/<yt:videoId>([\w-]{11})<\/yt:videoId>/)||[])[1];
    if(!id||!/(?:^| )(?:brasil|brazil)(?: |$)/.test(normalize(title)))continue;
    const publication=(entry[1].match(/<published>([^<]+)<\/published>/)||[])[1]||"";
    if(publication&&!Number.isNaN(Date.parse(publication))&&Date.parse(publication)<Date.now()-90*86400000)continue;
    // Titles may simply say "ARTIST NO BRASIL"; no concert keyword is required.
    const subject=normalize(title).split(/\b(?:no|ao|vem ao|volta ao) (?:brasil|brazil)\b/)[0].trim();
    for(const artist of artists)if(subject===normalize(artist))found.push({artist,title,country:"BR",city:"",startsAt:"",url:"https://www.youtube.com/watch?v="+id,source:"José Norberto Flesch",...(publication?{publishedAt:publication}:{}),status:"unverified"});
  }
  return found;
}
export function fleschPublicPage(html:string,artists:string[],countries:string[]):ShowEvent[] {
  const script=html.match(/(?:var\s+)?ytInitialData\s*=\s*(\{[^\n]*?\});?\s*<\/script>/)?.[1];
  if(!script)return [];
  const entries:string[]=[];let visited=0;
  function walk(input:unknown,depth=0) {
    if(!input||typeof input!=="object"||depth>25||visited++>20000)return;
    const value=record(input);
    if(Array.isArray(input)){input.forEach(item=>walk(item,depth+1));return;}
    const id=value.videoId||((value.contentType==="LOCKUP_CONTENT_TYPE_VIDEO")?value.contentId:"");
    const titleData=record(value.title),metadata=record(record(value.metadata).lockupMetadataViewModel);
    const title=array(titleData.runs).map(run=>String(record(run).text||"")).join("")||titleData.simpleText||record(metadata.title).content;
    const age=normalize(String(record(value.publishedTimeText).simpleText||JSON.stringify(metadata.metadata||"")));
    const stale=/(?:[1-9]\d* )?(?:years? ago|anos? atras)/.test(age)||/(?:[4-9]|\d{2,}) (?:months? ago|meses? atras)/.test(age)||/ha (?:[1-9]\d* )?anos?/.test(age)||/ha (?:[4-9]|\d{2,}) meses?/.test(age);
    if(!stale&&typeof id==="string"&&/^[\w-]{11}$/.test(id)&&typeof title==="string")entries.push(`<entry><title>${title.replace(/&/g,"&amp;").replace(/</g,"&lt;")}</title><yt:videoId>${id}</yt:videoId></entry>`);
    for(const nested of Object.values(value))if(typeof nested==="object")walk(nested,depth+1);
  }
  try{walk(JSON.parse(script));}catch{return [];}
  const found=fleschItems(entries.join(""),artists,countries);
  return found.filter((event,index)=>found.findIndex(other=>other.artist===event.artist&&other.url===event.url)===index);
}
async function readPage(url:string,transport:typeof fetch) {
  let current=url;
  for(let redirects=0;redirects<=3;redirects++) {
    const response=await transport(current,{redirect:"manual",headers:{Accept:"text/html,application/xhtml+xml,application/atom+xml","User-Agent":"RockShowBot/1.0 (public concert calendar)"},signal:AbortSignal.timeout(10000)});
    if([301,302,303,307,308].includes(response.status)) {
      const next=officialURL(response.headers.get("location")||"",current);
      const youtubeRedirect=new URL(current).hostname==="www.youtube.com"&&(()=>{try{const target=new URL(response.headers.get("location")||"",current);return target.origin==="https://www.youtube.com"&&!target.username&&!target.password?target.href:null;}catch{return null;}})();
      if(!next&&!youtubeRedirect)throw new Error("redirecionamento fora das fontes oficiais");current=next||youtubeRedirect as string;continue;
    }
    if(!response.ok)throw new Error("HTTP "+response.status);
    if(Number(response.headers.get("content-length"))>2000000)throw new Error("página maior que 2 MB");
    const reader=response.body?.getReader();if(!reader)return {html:"",url:current};
    const chunks:Uint8Array[]=[];let size=0;
    try{while(true){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>2000000)throw new Error("página maior que 2 MB");chunks.push(part.value);}}
    finally{await reader.cancel();}
    const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
    const html=new TextDecoder().decode(bytes);
    if(/(?:just a moment|verify you are human|access denied|disculpa, detectamos actividad sospechosa)/i.test(html.slice(0,20000)))throw new Error("proteção contra consultas automáticas");
    return {html,url:current};
  }
  throw new Error("redirecionamentos em excesso");
}
export async function collectSource(source:RadarSource,artists:string[],countries:string[],transport:typeof fetch=fetch) {
  const events:ShowEvent[]=[],candidates:SourcePage["candidates"]=[],warnings:string[]=[];
  const inspected:string[]=[];
  try {
    let page;
    try{page=await readPage(source.feed||source.url,transport);}
    catch(error){
      if(source.kind!=="journalist"||!source.feed)throw error;
      warnings.push(`${source.name}: feed indisponível (${(error as Error).message}); tentando página pública do canal.`);
      page=await readPage(source.url+"/videos",transport);
    }
    inspected.push(page.url);
    if(source.kind==="journalist")events.push(...(page.url.includes("/feeds/")?fleschItems(page.html,artists,countries):fleschPublicPage(page.html,artists,countries)));
    else {
      if(source.id.startsWith("primavera-")&&countries.some(country=>source.countries.includes(country)))events.push(...primaveraLineupPage(page.html,page.url,source,artists));
      const result=officialPage(page.html,page.url,source,artists,countries);events.push(...result.events);candidates.push(...result.candidates);
      // Inspect several distinct artist pages; the first two links often cover
      // only one tour or contain no structured data at all.
      for(const url of [...new Set(candidates.map(item=>item.url))].slice(0,6)) {
        try{const detail=await readPage(url,transport);inspected.push(detail.url);events.push(...officialPage(detail.html,detail.url,source,artists,countries).events);if(countries.includes("BR"))events.push(...liveNationArtistPage(detail.html,detail.url,source,artists));}
        catch(error){warnings.push(`${source.name}: ${url} — ${(error as Error).message}.`);}
      }
    }
  }catch(error){warnings.push(`${source.name}: ${(error as Error).message}. Complementar pela pesquisa pública.`);}
  return {source:source.id,name:source.name,events,candidates,inspected,warnings,coverage:source.kind==="journalist"?"recent public feed or public channel page; partial coverage":source.id.startsWith("primavera-")?"official dated festival lineup plus structured event data":"structured data and up to two detail pages; partial coverage"};
}
export function sourceBatch(countries:string[],offset:number) {
  const relevant=sourcesForCountries(countries),sources=[...relevant.official,...relevant.journalism];
  return {batch:sources.slice(offset,offset+2),total:sources.length,nextOffset:offset+2<sources.length?offset+2:null};
}
