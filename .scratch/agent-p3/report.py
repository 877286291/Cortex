"""Render a self-contained report with paired state and tool traces."""
from analyze import *

rows=read()
stats=table(rows)
a,b=stats['全部']
p3=[r for r in rows if r['arm']=='B']
g=diagnostic([r for r in rows if r["arm"]=="A"]); c=diagnostic(p3)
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
def matched():
    common={key(r) for r in rows}-{key(r) for r in rows if not r['success']}
    if len(common) < 2:
        return ""
    left,right=[summary([r for r in rows if key(r) in common and r['arm']==a]) for a in 'AB']
    return (f'<p>两版同一轮都通过的 {len(common)} 对中，总 token {left["total"]:,} → {right["total"]:,}，'
            f'首段非空正文 {left["first_visible_s"]:.3f} → {right["first_visible_s"]:.3f} 秒，'
            f'平均完成 {left["seconds"]:.3f} → {right["seconds"]:.3f} 秒。该子集仅供参考。</p>')

def timings():
    output = []
    for group in [*GROUPS.values(), '全部']:
        left, right = stats[group]
        def cell(field):
            return f'<td>{left[field]:.3f} → {right[field]:.3f}</td>'
        cells = ''.join(cell(field) for field in ('first_visible_s','final_start_s','seconds','p90'))
        output.append(f'<tr><td>{group}</td>{cells}</tr>')
    return ('<div class="scroll"><table><thead><tr><th>场景</th><th>首段非空正文</th>'
            '<th>最终答案开始</th><th>平均完成</th><th>完成 P90</th></tr></thead>'
            '<tbody>'+''.join(output)+'</tbody></table></div>')

def breakdown(part):
    fields=["n","initial","gaps","load","target","completed","direct","ok"]
    def tr(side):
        d=diagnostic([r for r in part if r["arm"]==side])
        return '<tr><td>'+("P2" if side=="A" else "P3")+'</td>'+''.join(f'<td>{d[n]}</td>' for n in fields)+'</tr>'
    return ('<div class="scroll"><table><thead><tr><th>版本</th><th>指定轮次</th><th>首轮可用</th>'
            '<th>首轮缺失</th><th>调用补载工具</th><th>补载后调用目标</th><th>补载调用且通过</th><th>直接调用未展示工具</th>'
            '<th>最终通过</th></tr></thead><tbody>'+tr('A')+tr('B')+'</tbody></table></div>')

def supplement(rows):
    x,y=[summary([r for r in rows if r['arm']==arm]) for arm in 'AB']
    return (breakdown(rows) + f'<p>总 token {x["total"]:,} → {y["total"]:,}（{rate(x["total"],y["total"])}），'
            f'平均 {x["seconds"]:.2f} → {y["seconds"]:.2f} 秒，工具请求 {x["tools"]} → {y["tools"]} 次。</p>')

def additional():
    if not Path('probe.jsonl').exists():
        return ''
    z=probes()
    extra = ('<h2>新措辞补充测试</h2><p>另测快捷方式、事务登记、跨会话称呼和附件交付，每题两次。题目没有点名工具，不计入主测试。</p>'+supplement(z))
    if Path('blind.jsonl').exists():
        extra += ('<h2>去掉系统补载提示</h2><p>重复相同的 4 道补充题，去掉系统指令里要求调用 load_tools 的句子，统一使用中性工具说明。保留工具名、参数及其他操作指导。</p>'+supplement(probes('blind')))
    return extra
outlier=sensitivity(rows)
big=outlier['removed']
x,y=outlier['overall']
pairs=[]
for r in sorted(p3,key=lambda x:(list(NAMES).index(x['case']),x['turn'],x['rep'])):
    pair=[z for z in rows if key(z)==key(r)]
    pairs.append(sorted(pair,key=lambda z:z['arm']))
for source in ('probe','blind'):
    if Path(source+'.jsonl').exists():
        records=probes(source)
        for r in records:
            r["suite"]="新措辞补充测试" if source=="probe" else "去掉系统补载提示"
        for r in records:
            if r["arm"]=="A":
                pairs.append([r,next(other for other in records if other["arm"]=="B" and key(r)==key(other))])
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
<header><b>CORTEX　/　多轮任务评测</b><span>qwen3.8-27b　·　P2 → P3　·　两版均为自动思考</span></header>'''
html=head+f'''
<h1>总 token {pct('total')}，完整任务通过 {a['passed']} → {b['passed']} 组</h1>
<p>12 个场景各重复两次，每版 24 段会话、56 个用户请求。每个后续问题接着本版前一轮的真实回答和文件状态。完整任务要求每一轮都通过。</p>
<div class="cards">{tile('单轮平均 token',f"{a['per_turn']:,.0f} → {b['per_turn']:,.0f}",pct('total')+' · 含对话摘要')}
{tile('平均完成时间',both('seconds')+' 秒',pct('seconds')+' · 每轮')}
{tile('单轮通过数',str(a['ok'])+' → '+str(b['ok']), '每版 56 轮')}
{tile('平均首段非空正文',both('first_visible_s')+' 秒',pct('first_visible_s')+' · 含进度文字')}</div>
{results([*GROUPS.values(),'全部'])}
<h2>响应时间（秒）</h2>
{timings()}
<p>首段非空正文可能是进度说明。最终答案从最后一条助手消息首次出现非空文字算起。沿用上一轮统计首个正文片段（含空白）的平均时间为 {both('first_text_s')} 秒。输入 token {both('input')}，输出 token {both('output')}。较早失败也可能减少调用和耗时。</p>
<p>模型请求 {both('llm')} 次，触发核验重试 {both('retry')} 轮。P3 检查了 {b['calculationChecks']} 次汇总表写入，拦截 {b['calculationMismatches']} 次计算偏差，检测到工具循环 {b['toolLoopStopped']} 轮。</p>
{matched()}
<p>在 56 对请求中，P3 有 {paired(rows)["first_visible_s"]["faster"]} 对更早显示正文，{paired(rows)["seconds"]["faster"]} 对更早完成，{paired(rows)["total"]["faster"]} 对使用更少 token。两版有进度正文的请求数为 {both('plans')}。</p>
<h2>单次高消耗对平均值的影响</h2>
<p>单轮最高消耗出现在 {dict(A="P2",B="P3")[big["arm"]]}「{big["name"]}」第 {big["rep"]} 次、第 {big["turn"]} 轮，发出 {big["llm"]} 次模型请求，使用 {big["total"]:,} token。主结果保留该轮。按上轮规则，供应商交付题按落盘文件判分，空正文另行统计。两版正文为空的轮次为 {both("empty")}。</p>
<p>同时剔除两版对应的整段会话后，每版剩余 {x["sessions"]} 段。总 token {x["total"]:,} → {y["total"]:,}（{rate(x["total"],y["total"])}），平均 {x["seconds"]:.3f} → {y["seconds"]:.3f} 秒，工具请求 {x["tools"]} → {y["tools"]} 次，全程通过 {x["passed"]} → {y["passed"]} 段。</p>
<h2>22 次需要特定工具的请求</h2>
{breakdown(rows)}
<p>相同的用户题目，不指定工具名。主测试保留系统指令中的补载提示。首轮可用表示目标工具或同类替代工具至少有一个已展示。补载后调用必须发生在新的模型请求中。P3 主测试有 {c["retry"]} 轮因操作结果不足触发核验重试。</p>
{additional()}
<h2>分任务结果</h2>{results(NAMES.values())}
<h2>逐轮查看回答和调用</h2><p>通过场景菜单可切换至补充测试。展开每对结果可查看逐次请求、模型回答和工作区文件。</p>
<div class="controls"><select id="filter" aria-label="结果筛选"><option>全部配对</option><option>首轮工具缺口</option><option>P3 未通过</option><option>P3 触发核验重试</option><option>P3 新增通过</option><option>P3 消耗增加</option></select>
<select id="suite" aria-label="场景"><option>主测试全部场景</option>{''.join('<option>'+v+'</option>' for v in dict.fromkeys(a['suite'] for a,b in pairs))}</select><span id="count"></span></div><div id="list"></div>
<h2>范围与计分</h2>
<p>长对话含固定的 51 轮历史。跨轮纠错题将摘要阈值临时设为 6,000，其余沿用部署值。文件题包含外部变更。调研题使用公开 PEP 原文、合成项目制度和本地厂商材料。判分检查答案、引用、真实文件与交付结果。统一识别金额的空格和逗号千分位。每项仅重复两次，结果仅适用于本组任务。</p>
<p>所有 token 来自真实模型返回的 usage。时间从协调器开始到本轮事件流结束，包含工具耗时。无浏览器渲染时间。补充测试、预热和早期试跑均不计入主结果。</p></main>
<script>const pairs='''+json.dumps(pairs,ensure_ascii=False,separators=(',',':')).replace('<',r'\u003c')+''';
const by=id=>document.getElementById(id);
const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const label=r=>'<span class="'+(r.success?'good':'bad')+'">'+(r.success?'通过':'未通过')+'</span>';
const title={A:'P2',B:'P3'};
function card(r){
 const logs=r.requests.map((q,j)=>(j+1)+'. '+q.total+' token · '+q.effort+'\\n可见工具　'+(q.visible.join(' · ')||'无')+'\\n本次请求　'+(q.tools.join(' · ')||'无')).join('\\n\\n');
 return '<section><b>'+title[r.arm]+'　'+label(r)+'</b><small>'+r.total.toLocaleString('en-US')+' token · '+r.seconds.toFixed(2)+' 秒 · '+r.llm+' 次模型请求</small><small>首段非空正文 '+(r.first_visible_s??'—')+' 秒 · 最终答案开始 '+(r.final_start_s??'—')+' 秒'+(r.calculationChecks?' · 分组校验 '+r.calculationChecks+' 次':'')+(r.toolLoopStopped?' · 循环终止':'')+(r.retry?' · 核验重试':'')+'</small><small>'+esc(r.calls.join(' → ')||'无工具调用')+'</small><pre>'+esc([...r.preambles,r.answer.trim()||'无回答'].join('\\n\\n'))+'</pre><details><summary>每次请求的工具列表</summary><pre>'+esc(logs)+'</pre></details>'+(Object.keys(r.state).length?'<details><summary>本轮结束后的测试文件</summary><pre>'+esc(Object.entries(r.state).map(([k,v])=>k+'\\n'+v).join('\\n\\n'))+'</pre></details>':'')+'</section>';
}
function render(){
 const ix=by('filter').selectedIndex,shown=pairs.filter(([a,b])=>(by('suite').selectedIndex ? by('suite').value===b.suite : !['新措辞补充测试','去掉系统补载提示'].includes(b.suite))&&[true,a.gap||b.gap,!b.success,b.retry,!a.success&&b.success,b.total>a.total][ix]);
 by('count').textContent=shown.length+' 对　·　点击展开';
 by('list').innerHTML=shown.map(pair=>{
 const [a,b]=pair;
 return '<details><summary><b>＋ '+b.name+' · 第 '+b.turn+' 轮 / 第 '+b.rep+' 次</b><span>'+a.total+' → '+b.total+' token</span><span>P2 '+label(a)+'　P3 '+label(b)+'</span><span>'+b.activation+'</span></summary><div class="pair"><b>'+esc(b.prompt)+'</b>'+(b.target.length?'<p>预期工具或替代项　'+esc(b.target.join(' / '))+'</p>':'')+'<div class="grid">'+pair.map(card).join('')+'</div></div></details>';
 }).join('');
}
by('filter').onchange=render;by('suite').onchange=render;render();
</script></html>'''
Path('report.html').write_text(html)
