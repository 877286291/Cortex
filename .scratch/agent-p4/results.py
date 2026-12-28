"""Create a concise audit table alongside the drill-down."""
from analyze import GROUPS, SUPP, NAMES, json, Path

s=json.load(open("summary.json"))
lines=["# 五次重复测试结果", "", "以下均为 P3 → P4。每格的时间为每轮秒数。完整任务按整段会话计分。", ""]
emit=lines.append
def fmt(x):
    return f'{x:,}' if isinstance(x,int) else f'{x:.3f}'

def row(label,p):
    def metric(k):return ' → '.join(fmt(v[k]) for v in p)
    def passed(k,n):return ' → '.join(f'{v[k]}/{v[n]}' for v in p)
    x,y=p
    delta=f"{y['total']/x['total']-1:+.1%}"
    cells=[label,passed('passed','sessions'),passed('ok','n'),metric('total'),delta,*(metric(k) for k in ('first_visible_s','final_start_s','seconds','p95','tools'))]
    emit('| '+' | '.join(cells)+' |')

def header(label):
    emit(f'| {label} | 完整任务 | 单轮通过 | 总 token | 变化 | 首段非空正文 | 最终答案开始 | 完成均值 | 完成 P95 | 工具请求 |')
    emit('| --- |'+ ' ---: |'*9)

header("分组")
for g,p in s["by_group"].items():row(GROUPS[g],p)
for k,n in [('original','原题'),('expanded','新增题'),('overall','合计'),('focus','三道故障复现题'),('others','其余 21 题'),('without_polls','剔除两道串行读取题')]:row(n,s[k])
emit("\n## 三项修复的运行记录\n")
for k in ('four','poll'):
    old,new=s['by_case'][k]
    emit(f"- {NAMES[k]}，实际次数与顺序达标 {old['serial_ok']}/5 → {new['serial_ok']}/5。连同末行格式一起判分，通过 {old['passed']}/5 → {new['passed']}/5。循环保护触发 {old['toolLoopStopped']} → {new['toolLoopStopped']} 次。")
old,new=s['by_case']['recall']
emit(f"- 跨轮纠错，两轮都答对 {old['passed']}/5 → {new['passed']}/5。")
old,new=s['by_case']['tariff']
emit(f"- 阶梯计价，通过 {old['passed']}/5 → {new['passed']}/5。累计计算器调用 {old['calculator_calls']} → {new['calculator_calls']} 次，用量 {old['total']:,} → {new['total']:,} token。[逐步复算](rounding-audit.json)单列，不计入实测。")
emit("\n## 重复间波动\n")
header('重复')
for j,pair in enumerate(s['by_repeat'],1):row(str(j),pair)
emit("\n| 指标 | P3 最小至最大 | P4 最小至最大 | P3 变异系数 | P4 变异系数 | 变化的 95% 重采样区间 |")
emit('| --- | ---: | ---: | ---: | ---: | ---: |')
for key,title,m in [('total','总 token','token_pct'),('seconds','完成均值','time_pct'),('first_visible_s','首段正文','first_pct'),('session_rate','完整成功率（%）','success_pp')]:
    v=s['variation'][key]
    interval=' 至 '.join(f'{y:+.2f}' for y in s['bootstrap'][m])+(' 个百分点' if m=='success_pp' else '%')
    emit('| '+' | '.join([title,*[f"{fmt(d['min'])} 至 {fmt(d['max'])}" for d in v],*[str(d['cv_pct'])+'%' for d in v],interval])+' |')

x,y=s['common']
emit(f"\n两版均通过的 {x['n']} 对请求，总 token 为 {x['total']:,} → {y['total']:,}（{y['total']/x['total']-1:+.1%}），完成均值为 {x['seconds']:.3f} → {y['seconds']:.3f} 秒。")
x,y=s['overall']
emit(f"\n五次均通过的场景数为 {s['five_pass'][0]}/24 → {s['five_pass'][1]}/24。未经格式复核的原始单轮通过为 {x['raw_ok']}/205 → {y['raw_ok']}/205，原始全程通过为 {s['strict_sessions'][0]}/120 → {s['strict_sessions'][1]}/120。[判分口径](README.md)列出复核规则。")
emit(f"\nP4 共执行 {y['calculationChecks']} 次分组求和校验，拦截 {y['calculationMismatches']} 次不一致写入。金额核验补算 {y['rounding_retries']} 轮。循环保护触发 {y['toolLoopStopped']} 轮。循环题按实际调用序列和结果同时判分。")
counts=s["paired_sessions"]
emit(f"\n在 120 对相同任务中，两版均通过 {counts['both']} 对，P4 新增通过 {counts['gained']} 对，新增失败 {counts['lost']} 对，两版都未通过 {counts['neither']} 对。")
emit(f"\n计入失败成本后，每成功完成一段会话的平均 token 为 {x['total']/x['passed']:,.0f} → {y['total']/y['passed']:,.0f}。")
emit("\n## 逐题结果\n")
header('任务')
for k,t in NAMES.items():row(t,s['by_case'][k])
emit("\n## 同题五次的会话波动\n")
emit("总 token 和秒数范围按整段会话统计。变异系数为同题五次结果的样本标准差除以均值。\n")
emit("| 任务 | P3 总 token 范围 | P4 总 token 范围 | 用量变异系数 | P3 秒数范围 | P4 秒数范围 | 耗时变异系数 |")
emit("| --- |" + " ---: |"*6)
for k,p in s["case_variation"].items():
    cells=[NAMES[k]]
    for field in ("total","seconds"):
        cells.extend(f"{fmt(v[field]['low'])} 至 {fmt(v[field]['high'])}" for v in p)
        cells.append(" → ".join(str(v[field]['cv_pct'])+"%" for v in p))
    emit("| "+" | ".join(cells)+" |")
emit("\n## 补载测试（单独统计）\n")
header('条件')
for g,t in SUPP.items():row(t,s['supplement'][g])
Path('results.md').write_text('\n'.join(lines)+'\n')
