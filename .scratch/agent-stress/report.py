"""Render a self-contained report with paired state and tool traces."""
from analyze import *

rows,extra=read()
stats=table(rows)
a,b=stats['全部']
p1=[r for r in rows if r['arm']=='B']
g=missing(p1); c=missing(extra)
def f(x):return f'{x:,}' if type(x)==int else f'{x:.3f}'
def rate(x,y):return f'{y/x-1:+.1%}'.replace('-','−')
def both(k):return f'{f(a[k])} → {f(b[k])}'
def pct(k):return rate(a[k],b[k])
def tile(title,value,note):
    return f'<div><small>{title}</small><strong>{value}</strong><small>{note}</small></div>'
def tr(title,pair):
    x,y=pair
    return f'''<tr><td>{title}</td><td>{x["ok"]}/{x["n"]} → {y["ok"]}/{y["n"]}</td>
    <td>{x["passed"]}/{x["sessions"]} → {y["passed"]}/{y["sessions"]}</td>
    <td>{x["total"]:,} → {y["total"]:,}</td><td>{rate(x["total"],y["total"])}</td>
    <td>{x["seconds"]:.2f} → {y["seconds"]:.2f}</td><td>{x["tools"]} → {y["tools"]}</td></tr>'''
def results(keys):
    return '''<div class="scroll"><table><thead><tr><th>场景</th><th>通过轮次</th><th>全程通过</th><th>总 token</th>
    <th>变化</th><th>秒 / 轮</th><th>工具请求</th></tr></thead><tbody>'''+''.join(tr(k,stats[k]) for k in keys)+'</tbody></table></div>'
def misses(title,d):
    return '<tr><td>'+title+'</td>'+''.join(f'<td>{d[n]}/{d["n"]}</td>' for n in ['load','target','completed','direct','ok'])+'</tr>'
def diagnostic():
    return '''<div class="scroll"><table><thead><tr><th>首轮缺少预期工具</th><th>主动补载</th><th>补载后调用目标</th>
    <th>补载后完成任务</th><th>直接调用未展示工具</th><th>最终通过</th></tr></thead><tbody>'''+misses('P1 原版',g)+misses('移除补载指令',c)+'</tbody></table></div>'
pairs=[]
for r in sorted(p1,key=lambda x:(list(NAMES).index(x['case']),x['turn'],x['rep'])):
    pair=[z for z in rows+extra if key(z)==key(r)]
    pairs.append(sorted(pair,key=lambda z:z['arm']))
head='''<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cortex · 多轮任务实测</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f5f7f8;color:#192f37;font:15px/1.63 system-ui,sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1200px;margin:auto;padding:28px 4% 80px}
header,.controls,.summary,summary{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap}
header{border-bottom:1px solid #c6d2d7;padding:0 0 14px;letter-spacing:.04em}small,header,p{color:#52666d}
h1{font-size:clamp(26px,3.2vw,39px);letter-spacing:-.04em;line-height:1.3;margin:30px 0 10px}
p{margin:8px 0 16px}h2{font-size:21px;margin:32px 0 10px}strong{font-size:24px;display:block;font-weight:640}
.cards,.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:18px 0}
.cards div{padding:12px 16px;background:white;border-top:3px solid #087d74}
.cards div:last-child{border-color:#b56528}.scroll{overflow-x:auto}table{border-collapse:collapse;background:white;width:100%;white-space:nowrap}
th,td{padding:10px 12px;border-bottom:1px solid #dbe4e6;text-align:right;font-size:14px}th{color:#53656a;background:#e6edef;font-weight:550}
td:first-child,th:first-child{text-align:left}button,select{font:inherit;padding:5px 10px;background:white;border:1px solid #bfccce;border-radius:6px;cursor:pointer}
.controls{margin:10px 0;justify-content:flex-start}.controls span{margin-left:auto}
details{border:1px solid #dbe4e6;border-radius:7px;background:white;margin:7px 0}
summary{padding:12px;cursor:pointer}summary:hover,details[open] summary{background:#eff6f6}summary b{flex:1;min-width:195px}
.good{color:#037567}.bad{color:#a4411b}.pair{padding:12px 16px;overflow-wrap:anywhere}
.grid{grid-template-columns:repeat(auto-fit,minmax(min(100%,310px),1fr));margin:8px 0}
.grid section{background:#f5f7f8;min-width:0;padding:12px}.grid pre{max-height:330px;overflow:auto;white-space:pre-wrap;font:13px/1.5 system-ui,sans-serif}
.grid small{display:block;padding:4px 0}.grid summary{font-size:13px;padding:6px}.grid details pre{padding:8px}
@media(max-width:800px){.cards{grid-template-columns:1fr 1fr}.cards div{padding:9px}strong{font-size:20px}header{font-size:13px}summary{gap:4px}summary b{min-width:100%}}
</style><main>
<header><b>CORTEX　/　多轮任务评测</b><span>qwen3.8-27b　·　P0 → P1　·　两版均为自动思考</span></header>'''
html=head+f'''
<h1>总 token {pct('total')}，完整任务通过 {a['passed']} → {b['passed']} 组</h1>
<p>12 个场景各重复两次，每版 24 段会话、56 个用户请求。每个后续问题接着本版前一轮的真实回答和文件状态。完整任务要求每一轮都通过。</p>
<div class="cards">{tile('单轮平均 token',f"{a['per_turn']:,.0f} → {b['per_turn']:,.0f}",pct('total')+' · 含对话摘要')}
{tile('平均完成时间',both('seconds')+' 秒',pct('seconds')+' · 每轮')}
{tile('单轮通过数',str(a['ok'])+' → '+str(b['ok']), '每版 56 轮')}
{tile('P1 主动补载',str(g['load'])+' / '+str(g['n']), '仅统计预先标记并核实的缺口')}</div>
{results([*GROUPS.values(),'全部'])}
<p>平均首段正文 {both('first_text_s')} 秒，完成时间 P90 为 {both('p90')} 秒。输入 token {both('input')}，输出 token {both('output')}。较早失败也可能减少调用和耗时。</p>
<h2>没有用户提示时，能否找到缺少的工具？</h2>
{diagnostic()}
<p>用户题目没有工具名或补载要求。P1 原有系统提示包含按需补载指令。附加实验移除这句指令并改用中性工具说明，复用 P1 该轮前的回答和文件快照。直接调用指工具名没有出现在该次模型请求的工具定义里，执行器仍注册了它。直接调用本身不算补载。附加测试有一轮直接请求目标工具后又补载了别的工具，两列有重叠。</p>
<h2>分任务结果</h2>{results(NAMES.values())}
<h2>逐轮查看回答和调用</h2>
<div class="controls"><select id="filter" aria-label="结果筛选"><option>全部配对</option><option>首轮工具缺口</option><option>P1 未通过</option><option>P1 主动补载</option><option>P1 直接调用</option><option>P1 消耗增加</option></select>
<select id="suite" aria-label="场景"><option>所有场景</option>{''.join('<option>'+v+'</option>' for v in GROUPS.values())}</select><span id="count"></span></div><div id="list"></div>
<h2>范围与计分</h2>
<p>长对话含固定的 51 轮历史。跨轮纠错题将摘要阈值临时设为 6,000，其余沿用部署值。文件题包含外部变更。调研题使用公开 PEP 原文、合成项目制度和本地厂商材料。判分检查答案、引用、真实文件与交付结果。统一识别金额的空格和逗号千分位。每项仅重复两次，结果仅适用于本组任务。</p>
<p>所有 token 来自真实模型返回的 usage。时间从协调器开始到本轮事件流结束，包含工具耗时。无浏览器渲染时间。附加实验、预热和历史记录不完整的试跑均不计入主结果。</p></main>
<script>const pairs='''+json.dumps(pairs,ensure_ascii=False,separators=(',',':')).replace('<',r'\u003c')+''';
const by=id=>document.getElementById(id);
const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const label=r=>'<span class="'+(r.success?'good':'bad')+'">'+(r.success?'通过':'未通过')+'</span>';
const title={A:'P0',B:'P1',C:'移除补载指令'};
function card(r){
 const logs=r.requests.map((q,j)=>(j+1)+'. '+q.total+' token · '+q.effort+'\\n可见工具　'+(q.visible.join(' · ')||'无')+'\\n本次请求　'+(q.tools.join(' · ')||'无')).join('\\n\\n');
 return '<section><b>'+title[r.arm]+'　'+label(r)+'</b><small>'+r.total.toLocaleString('en-US')+' token · '+r.seconds.toFixed(2)+' 秒 · '+r.llm+' 次模型请求</small><small>'+esc(r.calls.join(' → ')||'无工具调用')+'</small><pre>'+esc(r.answer.trim()||'无回答')+'</pre><details><summary>每次请求的工具列表</summary><pre>'+esc(logs)+'</pre></details>'+(Object.keys(r.state).length?'<details><summary>本轮结束后的测试文件</summary><pre>'+esc(Object.entries(r.state).map(([k,v])=>k+'\\n'+v).join('\\n\\n'))+'</pre></details>':'')+'</section>';
}
function render(){
 const ix=by('filter').selectedIndex,shown=pairs.filter(([a,b])=>(!by('suite').selectedIndex||by('suite').value===b.suite)&&[true,b.gap,!b.success,b.load,b.unlisted,b.total>a.total][ix]);
 by('count').textContent=shown.length+' 对　·　点击展开';
 by('list').innerHTML=shown.map(pair=>{
 const [a,b]=pair;
 return '<details><summary><b>＋ '+b.name+' · 第 '+b.turn+' 轮 / 第 '+b.rep+' 次</b><span>'+a.total+' → '+b.total+' token</span><span>P0 '+label(a)+'　P1 '+label(b)+'</span><span>'+b.activation+'</span></summary><div class="pair"><b>'+esc(b.prompt)+'</b>'+(b.gap?'<p>首轮缺少的预期工具　'+esc(b.target.join(' / '))+'</p>':'')+'<div class="grid">'+pair.map(card).join('')+'</div></div></details>';
 }).join('');
}
by('filter').onchange=render;by('suite').onchange=render;render();
</script></html>'''
Path('report.html').write_text(html)
