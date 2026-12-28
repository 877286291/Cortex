"""Create a concise audit table alongside the drill-down."""
from analyze import GROUPS, SUPP, NAMES, json, Path

s=json.load(open("summary.json"))
lines=["# 五次重复测试结果", "", "以下均为 P2 → P3。每格的时间为每轮秒数。完整任务按整段会话计分。", ""]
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
for k,n in [('original','原题'),('expanded','新增题'),('overall','合计'),('without_polls','剔除两道串行读取题')]:row(n,s[k])
emit("\n## 重复间波动\n")
header('重复')
for j,pair in enumerate(s['by_repeat'],1):row(str(j),pair)
emit("\n| 指标 | P2 最小至最大 | P3 最小至最大 | P2 变异系数 | P3 变异系数 | 变化的 95% 重采样区间 |")
emit('| --- | ---: | ---: | ---: | ---: | ---: |')
for key,title,m in [('total','总 token','token_pct'),('seconds','完成均值','time_pct'),('first_visible_s','首段正文','first_pct'),('session_rate','完整成功率（%）','success_pp')]:
    v=s['variation'][key]
    interval=' 至 '.join(f'{y:+.2f}' for y in s['bootstrap'][m])+(' 个百分点' if m=='success_pp' else '%')
    emit('| '+' | '.join([title,*[f"{fmt(d['min'])} 至 {fmt(d['max'])}" for d in v],*[str(d['cv_pct'])+'%' for d in v],interval])+' |')

x,y=s['common']
emit(f"\n两版均通过的 {x['n']} 对请求，总 token 为 {x['total']:,} → {y['total']:,}（{y['total']/x['total']-1:+.1%}），完成均值为 {x['seconds']:.3f} → {y['seconds']:.3f} 秒。")
x,y=s['overall']
emit(f"\n五次均通过的场景数为 {s['five_pass'][0]}/24 → {s['five_pass'][1]}/24。未经格式复核的原始单轮通过为 {x['raw_ok']}/205 → {y['raw_ok']}/205，原始全程通过为 {s['strict_sessions'][0]}/120 → {s['strict_sessions'][1]}/120。[判分口径](README.md)列出复核规则。")
emit(f"\nP3 共执行 {y['calculationChecks']} 次分组求和校验，拦截 {y['calculationMismatches']} 次不一致写入。循环保护触发 {y['toolLoopStopped']} 轮。循环题按实际调用序列和结果同时判分。")
emit("\n## 逐题结果\n")
header('任务')
for k,t in NAMES.items():row(t,s['by_case'][k])
emit("\n## 补载测试（单独统计）\n")
header('条件')
for g,t in SUPP.items():row(t,s['supplement'][g])
Path('results.md').write_text('\n'.join(lines)+'\n')
