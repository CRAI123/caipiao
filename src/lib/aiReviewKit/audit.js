// 六彩种离线校验。纯函数，无网络或文件访问，不负责产生号码。
// 返回的 anyPrize 表示本次响应内至少一注获得常规奖的理论概率，非收益率。
// 池外补号额度由 poolSlack.js 统一给出：额度内记入 poolSlack（提示，不否决），超额度才算错误。
import { slackOf, slackNote } from './poolSlack.js'
function need(ok, reason) { if (!ok) throw new Error(reason) }
const isInt = (x, a, b) => Number.isInteger(x) && x >= a && x <= b
const arr = (xs, name) => {
  need(Array.isArray(xs) && xs.length > 0, name + ' 必须为非空数组')
  need(new Set(xs).size === xs.length, name + ' 存在重复')
}
function C(n,r) {
  if (r < 0 || r > n) return 0
  let k = Math.min(r,n-r), z = 1
  for (let i=1;i<=k;i++) z = Math.round(z*(n+1-i)/i)
  need(Number.isSafeInteger(z),'组合数超出整数精度')
  return z
}
const rate = (wins,total) => ({wins,total,probability:wins/total,percent:+(100*wins/total).toFixed(8)})
function zone(pool,xs,count,max,key,game,slack) {
  arr(pool,key+' 候选池')
  need(pool.every(n=>isInt(n,1,max)),key+' 候选越界')
  arr(xs,key)
  need(xs.length===count && xs.every((v,i)=>isInt(v,1,max) && (i===0||xs[i-1]<v)),key+' 数量、排序或取值范围不合规')
  const quota=slackOf(game,key)
  const out=xs.filter(v=>!pool.includes(v))
  need(out.length<=quota,key+' 池外补号 '+out.join(',')+' 超出上限 '+quota+' 个')
  out.forEach(v=>slack.push({zone:key,value:v}))
}
export function kl8Rates(n) {
  need(isInt(n,1,10),'快乐8玩法必须是 1 至 10 的整数')
  const low=[0,1,2,2,2,3,3,4,4,4,5][n], total=C(80,n)
  const events=Array.from({length:n+1},(_,h)=>({hits:h,win:h>=low||(h===0&&n>=7),ways:C(20,h)*C(60,n-h)}))
  need(events.reduce((a,x)=>a+x.ways,0)===total,'总组合数异常')
  const wins=events.reduce((a,x)=>a+(x.win?x.ways:0),0)
  return {anyPrize:rate(wins,total),top:rate(C(20,n),total),expectedHits:n/4,events}
}
function qxc(s) {
  need(typeof s==='string' && /^[0-9](?: [0-9]){5} (?:[0-9]|1[0-4])$/.test(s),'七星彩须为 7 项规范字符串，末位在 0 至 14')
  return s.split(' ').map(Number)
}
// 计算五注任意奖的并集。用五维计数状态保留所有尚未有任一注命中三位的前缀。
function seven(xs) {
  const t=xs.map(qxc)
  let states=new Map([['0'.repeat(t.length),1]])
  for(let i=0;i<6;i++) {
    const step=new Map()
    for(const [key,ways] of states) for(let digit=0;digit<10;digit++) {
      const v=t.map((row,j)=>Number(key[j])+Number(row[i]===digit))
      if (v.some(x=>x>=3)) continue
      const k=v.join('')
      step.set(k,(step.get(k)||0)+ways)
    }
    states=step
  }
  const missFront=[...states.values()].reduce((a,b)=>a+b,0)
  const tails=new Set(t.map(v=>v[6])).size
  const total=15000000
  return {tickets:t.length,distinctLast:tails,anyPrize:rate(total-missFront*(15-tails),total),top:rate(t.length,total),singleAny:rate(1221900,total)}
}
function permutations(s) {
  const [a,b,c]=s
  return [...new Set([a+b+c,a+c+b,b+a+c,b+c+a,c+a+b,c+b+a])]
}
const canonical=s=>[...s].sort().join('')
function triple(p,o,game,slack) {
  const union=new Set(),groups=new Set(),seen=new Set(),overlap=[]
  for (const [name,n,kind] of [['group',2,3],['group3',1,2],['straight',3,0]]) {
    arr(p[name],name+' 池');arr(o[name],name)
    need(p[name].every(s=>typeof s==='string' && /^\d{3}$/.test(s) && (!kind || new Set(s).size===kind)),name+' 候选的类型、格式或数字重复次数不合法')
    need(o[name].length===n,name+' 条数不符合本接口')
    const quota=slackOf(game,name)
    let used=0
    for(const s of o[name]) {
      need(typeof s==='string' && /^\d{3}$/.test(s) && (!kind || new Set(s).size===kind),name+' 号码格式或数字重复次数不合法')
      if(!p[name].includes(s)) {
        need(used<quota,name+' 池外补号超出上限 '+quota+' 条')
        used++
        slack.push({zone:name,value:s})
      }
      if(kind) {
        const k=canonical(s)
        need(!groups.has(k),'组选的等价排列重复')
        groups.add(k)
        for(const v of permutations(s)) union.add(v)
      } else {
        if(union.has(s)) overlap.push(s)
        seen.add(s); union.add(s)
      }
    }
  }
  return {tickets:6,anyPrize:rate(union.size,1000),straight:rate(seen.size,1000),overlap,coveredOutcomes:[...union].sort()}
}
function dual(game,fuyun) {
  const ssq=game==='ssq', N=ssq?33:35, n=ssq?6:5, M=ssq?16:12,m=ssq?1:2
  let ordinary=0,extra=0,all=0
  for(let f=0;f<=n;f++)for(let b=0;b<=m;b++) {
    const w=C(n,f)*C(N-n,n-f)*C(m,b)*C(M-m,m-b)
    all+=w
    if(ssq?(b===1||f>=4):(f+b>=3||b===2)) ordinary+=w
    if(ssq&&f===3&&b===0) extra+=w
  }
  need(all===C(N,n)*C(M,m),'分区组合计数异常')
  const on=rate(ordinary+extra,all),off=rate(ordinary,all)
  if(ssq && fuyun==null) return {top:rate(1,all),anyPrize:null,ifFuyunOn:on,ifFuyunOff:off,warning:'福运奖状态未核实，不能选用单一概率'}
  return {top:rate(1,all),anyPrize:ssq&&fuyun?on:off}
}
const issueRank=(s,id)=>{
  need(typeof s==='string' && /^\d{5}$|^\d{7}$/.test(s),'期号必须是五或七位数字字符串')
  const t=s.length===5?'20'+s:s
  need(+t.slice(-3)>0 && +t.slice(-3)<=366 && +t.slice(0,4)>=2000 && +t.slice(0,4)<2100, '期号范围异常 '+id)
  return Number(t)
}
const textOK=x=>typeof x==='string'&&x.trim().length>0
const len=s=>[...s].length
function note(o,keys) {
  need(textOK(o.analysis)&&textOK(o.summary)&&len(o.summary)<=80&&textOK(o.risk),'说明、摘要或风险字段不合规')
  need(o.reasons && typeof o.reasons==='object' && !Array.isArray(o.reasons),'reasons 应为对象')
  const allowed=new Set(keys.map(String))
  need(Object.keys(o.reasons).length===allowed.size && Object.keys(o.reasons).every(k=>allowed.has(k)&&textOK(o.reasons[k])),'reasons 须逐条对应且无池外键')
}
export function verify(input,o) {
  try {
    need(input && typeof input==='object' && o && typeof o==='object'&&!Array.isArray(o),'输入与输出必须是对象')
    const {game,pool:p,issue,history_end:h,play,stage='review',fuyun}=input
    const target=issueRank(issue,game)
    if(input.stats!=null || h!=null) need(issueRank(h,game)<target,'历史期号泄漏或截止期非法')
    need(!('error' in o),'模型返回错误，不能当作正常票面')
    need(p && typeof p==='object','缺少候选池')
    const slack=[]
    let out
    switch (game) {
      case 'kl8':
        need(isInt(play,1,10)&&['review','final'].includes(stage),'玩法或阶段有误')
        zone(p,o.picks,play,80,'picks',game,slack)
        if(stage==='final') need(textOK(o.summary)&&len(o.summary)<=60,'终审缺少合规 summary')
        else {
          need(o.confidence==='低'&&Array.isArray(o.key_points)&&isInt(o.key_points.length,2,4)&&o.key_points.every(textOK),'格式不合规')
          need(Array.isArray(o.risks)&&isInt(o.risks.length,1,3)&&o.risks.every(textOK)&&textOK(o.review)&&len(o.review)<=60,'缺少合规风险或复核说明')
        }
        out=kl8Rates(play);break
      case 'fc3d':case 'pl3':
        out=triple(p,o,game,slack);note(o,[...o.straight,...o.group,...o.group3]);break
      case 'qxc': {
        arr(p.straight,'七星彩候选');p.straight.forEach(qxc)
        arr(o.straight,'七星彩结果')
        need(o.straight.length===5,'七星彩必须正好 5 条完整候选')
        const qOut=o.straight.filter(s=>!p.straight.includes(s))
        need(qOut.length<=slackOf(game,'straight'),'七星彩池外补号超出上限 '+slackOf(game,'straight')+' 条')
        qOut.forEach(s=>{qxc(s);slack.push({zone:'straight',value:s})})
        out=seven(o.straight);note(o,o.straight);break
      }
      case 'dlt':
        zone(p.front,o.front,5,35,'front',game,slack);zone(p.back,o.back,2,12,'back',game,slack)
        out=dual(game);note(o,o.front);break
      case 'ssq':
        need(fuyun==null||typeof fuyun==='boolean','fuyun 必须为布尔值或 null')
        zone(p.red,o.red,6,33,'red',game,slack);zone(p.blue,[o.blue],1,16,'blue',game,slack)
        out=dual(game,fuyun);note(o,o.red);break
      default:throw new Error('未知彩种')
    }
    return {ok:true,game,issue,...out,poolSlack:slack.length?{used:slack,note:slackNote(slack)}:null}
  } catch(e) { return {ok:false,error:e.message} }
}


// 以下是开奖后的离线核对。只覆盖本文列明的基本玩法，不计奖金和地方加奖。
function checkDraw(xs,k,end) {
  arr(xs,'实际开奖')
  need(xs.length===k&&xs.every(x=>isInt(x,1,end)),'开奖数量或范围异常')
}
function posCount(a,b) {return a.filter(v=>b.includes(v)).length}
const dltLevels={'5,2':1,'5,1':2,'5,0':3,'4,2':3,'4,1':4,'4,0':5,'3,2':5,'3,1':6,'2,2':6,'3,0':7,'2,1':7,'1,2':7,'0,2':7}
const ssqLevels={'6,1':1,'6,0':2,'5,1':3,'5,0':4,'4,1':4,'4,0':5,'3,1':5,'0,1':6,'1,1':6,'2,1':6}
export function settle(input,o,draw) {
  const chk=verify(input,o)
  if(!chk.ok) return {status:'invalid',error:chk.error}
  const pending=reason=>({status:'pending',reason,winningTickets:null,anyPrize:null,topTickets:null})
  if(!draw) return pending('尚无开奖结果')
  try {
    const g=input.game
    need(draw.game===g&&input.issue===draw.issue,'彩种或期号不匹配')
    const rows=[]
    function add(hit,prize,top=false) {rows.push({hit,prize,won:prize!==null,top})}
    if(g==='kl8') {
      checkDraw(draw.nums,20,80)
      const h=posCount(o.picks,draw.nums)
      add(h,chk.events[h].win?'选'+input.play+'中'+h:null,h===input.play)
    } else if(g==='pl3'||g==='fc3d') {
      need(typeof draw.digits==='string'&&/^\d{3}$/.test(draw.digits),'三位数须为保留前导零的字符串')
      for(const k of ['straight','group','group3'])for(const ticket of o[k]) {
        const good=k==='straight'?ticket===draw.digits:canonical(ticket)===canonical(draw.digits)
        add({type:k,ticket},good?k:null,good&&k==='straight')
      }
    } else if(g==='qxc') {
      const a=qxc(draw.digits)
      for(const ticket of o.straight) {
        const t=qxc(ticket), f=t.slice(0,6).reduce((acc,x,i)=>acc+Number(x===a[i]),0), b=Number(a[6]===t[6])
        const lvl=b?[6,6,6,5,4,3,1][f]:[null,null,null,6,5,4,2][f]
        add([f,b],lvl,lvl===1)
      }
    } else if(g==='ssq') {
      checkDraw(draw.red,6,33);need(isInt(draw.blue,1,16),'蓝球范围错误')
      const f=posCount(o.red,draw.red),b=Number(o.blue===draw.blue)
      need(draw.fuyun==null||typeof draw.fuyun==='boolean','特别规定状态错误')
      if(input.fuyun!=null&&draw.fuyun!=null)need(input.fuyun===draw.fuyun,'特别规定状态冲突')
      const active=draw.fuyun??input.fuyun
      if(f===3&&!b&&active==null)return pending('需核对当期福运奖状态')
      const lvl=ssqLevels[[f,b]]??(active&&f===3&&!b?'福运奖':null)
      add([f,b],lvl,lvl===1)
    } else if(g==='dlt') {
      if(issueRank(input.issue,g)<2026014)return pending('需使用旧版大乐透奖级')
      checkDraw(draw.front,5,35);checkDraw(draw.back,2,12)
      const f=posCount(o.front,draw.front),b=posCount(o.back,draw.back)
      const lvl=dltLevels[[f,b]]??null
      add([f,b],lvl,lvl===1)
    }
    return {status:'ok',game:g,issue:input.issue,rows,tickets:rows.length,winningTickets:rows.filter(r=>r.won).length,anyPrize:rows.some(r=>r.won),topTickets:rows.filter(r=>r.top).length}
  } catch(e){return {status:'invalid',error:e.message}}
}
// 每个实验、彩种、玩法单独汇总。locked 只能由服务器查验事前快照后设置，不信任模型。
export function summarize(records) {
  need(Array.isArray(records),'应传入记录列表')
  const issues=new Map(),ids=new Map()
  let experiment, replay=0
  for(const r of records) {
    need(r&&typeof r.id==='string'&&r.id&&r.version&&r.input&&r.output,'缺记录 ID、版本、输入或输出')
    const key=[r.input.game,r.input.play??'',r.version].join('/')
    if(experiment==null)experiment=key
    need(key===experiment,'须按彩种、玩法和版本拆组')
    const id=JSON.stringify([r.input.issue,r.id]),body=JSON.stringify(r)
    if(ids.has(id)){need(ids.get(id)===body,'同一记录内容冲突');continue}
    ids.set(id,body)
    if(r.locked!==true){replay++;continue}
    const a=settle(r.input,r.output,r.draw)
    need(a.status!=='invalid',a.error)
    const k=r.input.issue
    if(!issues.has(k))issues.set(k,{tickets:0,wins:0,top:0,open:false,draw:null})
    const t=issues.get(k)
    if(a.status==='pending'){t.open=true;continue}
    const d=JSON.stringify(r.draw,(key,v)=>Array.isArray(v)?[...v].sort((x,y)=>x-y):v)
    need(t.draw===null||t.draw===d,'同期开奖数据不一致')
    t.draw=d;t.tickets+=a.tickets;t.wins+=a.winningTickets;t.top+=a.topTickets
  }
  const valid=[...issues.values()].filter(x=>!x.open)
  const sum=k=>valid.reduce((a,b)=>a+b[k],0)
  const n=valid.length, m=valid.filter(x=>x.wins>0).length
  return {experiment,settled_tickets:sum('tickets'),winning_tickets:sum('wins'),top_tickets:sum('top'),settled_issues:n,winning_issues:m,pending_issues:issues.size-n,replay_rows:replay,ticket_rate:n?sum('wins')/sum('tickets'):null,issue_rate:n?m/n:null}
}


