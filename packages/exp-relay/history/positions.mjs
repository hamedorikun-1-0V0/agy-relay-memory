// Retain the old ranked result. Provide the exact field / span for the next
// read, without assigning a new meaning or claiming that the terms form a quote.
const lower=s=>String(s??'').toLowerCase()
function locate(text,word) {
  // Find all literal occurrences, including overlaps. Regex indices refer
  // to the original UTF-16 string even when case conversion would change length.
  const escaped=word.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
  const regex=new RegExp('(?=('+escaped+'))','gi')
  return [...text.matchAll(regex)].map(m=>[m.index,m.index+m[1].length])
}
export function shortest(value,words){
  const occ=[],covered=[]
  for(const [i,word] of words.entries()){
    const spans=locate(value,word)
    if(!spans.length)continue
    covered.push(i)
    for(const [from,to] of spans)occ.push({i,from,to})
  }
  if(!covered.length)return {covered}
  occ.sort((a,b)=>a.from-b.from||a.to-b.to)
  const counts=new Map(),ends=[]
  let left=0,best=null
  for(const [j,e] of occ.entries()){
    counts.set(e.i,(counts.get(e.i)||0)+1)
    // Keep the largest end position, including nested / overlapping words.
    while(ends.length&&occ[ends.at(-1)].to<=e.to)ends.pop()
    ends.push(j)
    while(counts.size===covered.length){
      const l=occ[left],end=occ[ends[0]].to
      if(!best||end-l.from<best.end-best.start)best={start:l.from,end}
      if(ends[0]===left)ends.shift()
      counts.set(l.i,counts.get(l.i)-1)
      if(counts.get(l.i)===0)counts.delete(l.i)
      left++
    }
  }
  return {covered,...best}
}

export function anchor(item,words,length=4500) {
  const span=shortest(item.value,words)
  const width=(span.end??0)-(span.start??0)
  const before=Math.min(85,Math.max(0,Math.floor((length-width)/2)))
  let offset=Math.max(0,(span.start??0)-before)
  if(/[\uDC00-\uDFFF]/.test(item.value.charAt(offset)))offset--
  return {ref:item.ref,field:item.field,...span,offset,length}
}

// Keep separate entry points to distant matches. Do not splice their text.
export function extraPositions(item,pointer,words) {
  const remaining=pointer.covered.map(i=>words[i])
  const pages=[],spans=[]
  function cover(offset) {
    let end=offset+pointer.length
    if(/[\uDC00-\uDFFF]/.test(item.value.charAt(end)))end--
    pages.push(lower(item.value.slice(offset,end)))
  }
  cover(pointer.offset)
  for(const word of remaining){
    if(pages.some(t=>t.includes(lower(word))))continue
    const span=shortest(item.value.slice(pointer.start,pointer.end),[word])
    if(span.start==null)continue
    let offset=Math.max(0,pointer.start+span.start-Math.min(85,Math.max(0,pointer.length-word.length)))
    if(/[\uDC00-\uDFFF]/.test(item.value.charAt(offset)))offset--
    if(offset===pointer.offset||spans.some(s=>s.offset===offset))continue
    cover(offset)
    spans.push({ref:item.ref,offset,length:pointer.length})
  }
  return spans
}

export function navigation(corpus,item,query,budget=4500) {
  const terms=[...new Set(lower(query).trim().split(/\s+/).filter(Boolean))]
  const via=item.links.find(l=>l.kind==='input')
  const input=via?corpus.resolve(via.ref).item:null
  const candidates=[item,...(input?[input]:[])].map(x=>anchor(x,terms,budget))
  const fields=candidates.filter(x=>x.covered.length>0)
  const single=fields.find(x=>x.covered.length===terms.length)
  const tags=terms.flatMap((word,i)=>lower(item.tool).includes(word)?[i]:[])
  const primary=single?[single]:fields
  const coverage=new Set(primary.flatMap(x=>x.covered))
  const missing=terms.flatMap((_,i)=>coverage.has(i)?[]:[i])
  const mode=!terms.length?'browse':single?'single':!missing.length?'split':
    missing.every(i=>tags.includes(i))?'tool-name':'unresolved'
  const extra=primary.flatMap(a=>extraPositions(corpus.resolve(a.ref).item,a,terms))
  return {mode,primary,extra,choices:fields,tags,relatedBy:input?via.basis:undefined}
}
