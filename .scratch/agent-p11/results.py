"""Create a concise audit table alongside the drill-down."""
from analyze import GROUPS, SUPP, NAMES, json, Path

s=json.load(open("summary.json"))
lines=["# 五次重复测试结果", "", "以下均为 P10 → P11。每格的时间为每轮秒数。完整任务按整段会话计分。", ""]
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
for k,n in [('research_all','两组调研合计'),('json_cases','三道 JSON 计算题'),('overall','合计'),('focus','三道故障复现题'),('others','其余 21 题'),('without_polls','剔除两道串行读取题')]:row(n,s[k])
emit("\n## 派生金额与文件操作\n")
header("场景")
for k in ('vendor','config','orders','stock'):
    row(NAMES[k],s['by_case'][k])
a,b=s['injection']
emit(f"\n独立注入相同的历史错误回答，每版 5 轮。报告正确 {a['passed']} → {b['passed']} 份，出现错误金额 3,480 的报告 {a['wrong_price']} → {b['wrong_price']} 份。此项不并入主测。总 token {a['total']:,} → {b['total']:,}，工具请求 {a['tools']} → {b['tools']}，平均耗时 {a['seconds']:.2f} → {b['seconds']:.2f} 秒。")
new=s['overall'][1]
lo,hi=s['file_tail_interval']
emit(f"\nP11 在 {new['quoteVerified']} 轮复算报价，其中 {new['reportVerified']} 轮写入报告。筛选合计核验 {new['amountVerified']} 轮。核对版本后直接交付 {new['deliveryComplete']} 轮。配置修改后额外回读 {s['rereads'][0]} → {s['rereads'][1]} 轮。文件 P95 变化的 95% 重采样区间为 {lo:+.2f}% 至 {hi:+.2f}%。")
emit("\n## 项目知识库、文件复用与思考预算\n")
header("项目调研")
for k in ('policy','council'):
    row(NAMES[k],s['by_case'][k])
row('项目调研合计',s['project'])
x,y=s['project']
lo,hi=s['project_bootstrap']['token_pct']
emit(f"\n两题各 5 段，共每版 15 轮。项目检索调用 {x['project_queries']} → {y['project_queries']}，文件读取 {x['read_calls']} → {y['read_calls']}。P11 记录 {y['completeHits']} 次完整命中，{y['projectContext']} 轮沿用已重新核验的引用。项目 token 变化的 95% 重采样区间为 {lo:+.2f}% 至 {hi:+.2f}%。")
emit("\n| 文件操作五次重复 | P10 变异系数 | P11 变异系数 |")
emit("| --- | ---: | ---: |")
for k,label in [('total','总 token'),('tools','工具请求'),('seconds','完成均值'),('p95','P95')]:
    x,y=s['priority']['files']['variation'][k]
    emit(f"| {label} | {x['cv_pct']}% | {y['cv_pct']}% |")
emit(f"\n文件组有 {s['by_group']['files'][1]['reusedOutput']} 轮复用了版本一致的上轮成品。")
new=s['overall'][1]
lo,hi=s['p95_interval']
emit(f"\n自动模式在 {new['changed_rounds']} 轮中调整工具后的思考档位 {new['budgetChanges']} 次。任务首个请求的档位均保持一致。整体完成时间 P95 变化的 95% 重采样区间为 {lo:+.2f}% 至 {hi:+.2f}%。")
emit("\n## 文件操作和复杂调研分轮对比\n")
emit("| 场景 | 通过轮数 | 总 token | 输入 token | 工具调用 | glob 和 grep | 工具结果字符 | 完成均值 |")
emit("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
for g, dataset in s['priority'].items():
    for t, pair in dataset['stages'].items():
        cells = [' → '.join(fmt(d[k]) for d in pair) for k in ('ok','total','input','tools','discovery','modelResultChars','seconds')]
        emit('| ' + GROUPS[g] + f'第 {t} 轮' + ' | ' + ' | '.join(cells) + ' |')
emit("\n每行每版 20 轮，字符数累计所有模型请求中的工具结果，含重复传入部分，非 token 计量。按场景分层、以整段配对会话为单位重采样。\n")
for g, dataset in s['priority'].items():
    if dataset['common']:
        a,b=dataset['common']
        emit(f"- {GROUPS[g]}两版均通过的 {a['sessions']} 对会话合计 {a['total']:,} → {b['total']:,} token（{b['total']/a['total']-1:+.1%}）。")
    changes = '、'.join(f"{y['total']/x['total']-1:+.1%}" for x,y in s['repeat_totals'][g])
    low,high = dataset['intervals']['token_pct']
    x,y = dataset['variation']['total']
    emit(f"- {GROUPS[g]}五次总 token 变化为 {changes}，变异系数 {x['cv_pct']}% → {y['cv_pct']}%，用量变化 95% 区间为 {low:+.2f}% 至 {high:+.2f}%。")
emit("\n## 跨表汇总的交付约束复核\n")
emit("第 3 轮要求交付时不再改动数据。逐段比较第 2 轮和第 3 轮文件快照，并核查写入、编辑和执行请求。原评分只检查最终文件和交付卡片，以下记录独立列出。\n")
for label,summary in zip(("P10","P11"),s['overall']):
    cases = [r for r in s['delivery_audit'] if r['label'] == label]
    emit(f"- {label} 有 {sum(bool(r['visible']) for r in cases)}/5 轮提供修改工具，{sum(bool(r['mutations']) for r in cases)}/5 轮请求修改，{sum(r['changed'] for r in cases)}/5 轮改变文件。")
emit(f"- P11 真实主测出现 {s['overall'][1]['calculationCorrections']} 次确定性纠错。")
for audit in s['delivery_audit']:
    if audit['changed'] or audit['mutations']:
        emit(f"- {audit['label']} 第 {audit['rep']} 次涉及 {', '.join(audit['mutations']) or '文件变化'}，文件快照{'已变更' if audit['changed'] else '未变更'}，交付轮原评分{'通过' if audit['passed'] else '未通过'}。")
emit("\n## 高消耗请求与停止原因\n")
emit("| 指标 | P10 | P11 |")
emit("| --- | ---: | ---: |")
for key,title in [('tokens_p95','单轮 token P95'),('tokens_p99','单轮 token P99'),('max_tokens','单轮最高 token'),('top5','最高五轮合计 token'),('expensive','用量至少 20,000 token 的轮数'),('tool_max','单轮最大工具调用数'),('max_s','最慢单轮秒数')]:
    emit('| '+' | '.join([title,*[fmt(c[key]) for c in s['overall']]])+' |')
new=s['overall'][1]
emit(f"\nP11 复用 {new['context_pages']} 份资料作为模型上下文，涉及 {new['context_turns']} 轮。停止原因按实际触发统计。")
for reason,name in [('cycle','相同周期'),('duplicate_write','重复写入'),('no_progress','无新进展'),('budget','预算耗尽')]:
    emit(f"- {name}触发 {new['stops'].get(reason,0)} 轮。")
emit("\n[历史 P6 异常离线重放](replay.json)在第 5 次调用后停止。该记录独立于本轮实测。")
emit("\n## 上下文复用和计算器\n")
emit(f"- P11 跨轮复用文件读取结果 {s['overall'][1]['cross_turn_hits']} 次，发生在 {s['overall'][1]['cross_turn_rounds']} 轮。复用仍统计为工具请求。")
for k in ('four','poll'):
    old,new=s['by_case'][k]
    emit(f"- {NAMES[k]}，实际次数与顺序达标 {old['serial_ok']}/5 → {new['serial_ok']}/5。连同末行格式一起判分，通过 {old['passed']}/5 → {new['passed']}/5。循环保护触发 {old['toolLoopStopped']} → {new['toolLoopStopped']} 次。")
old,new=s['by_case']['recall']
emit(f"- 跨轮纠错，两轮都答对 {old['passed']}/5 → {new['passed']}/5。")
old,new=s['by_case']['tariff']
emit(f"- 阶梯计价，通过 {old['passed']}/5 → {new['passed']}/5。累计计算器调用 {old['calculator_calls']} → {new['calculator_calls']} 次，用量 {old['total']:,} → {new['total']:,} token。[逐步复算](rounding-audit.json)单列，不计入实测。")
calc=s['by_group']['calc']
a,b=s['json_cases']
emit(f"- 三道计算题在整个回答中直接返回可解析且正确的 JSON 共 {a['plain_json']}/15 → {b['plain_json']}/15。仅阶梯计价明确要求纯 JSON。原有主测口径不变。")
emit(f"- 复杂计算的计算器调用从 {calc[0]['calculator_calls']} 次变为 {calc[1]['calculator_calls']} 次。P11 有 {calc[1]['batch_calls']} 次调用提交多条赋值，涉及 {calc[1]['batch_turns']} 轮。计算器报错 {calc[0]['calculator_errors']} → {calc[1]['calculator_errors']} 次。")
emit(f"- P11 主测本地调整格式 {s['overall'][1]['format_normalized']} 轮，模型重排 {s['overall'][1]['format_retry']} 轮。")
emit("\n## 长对话每次重复\n")
header('重复')
for j,pair in enumerate(s['repeat_totals']['long'],1):row(str(j),pair)
row('合计',s['by_group']['long'])
emit("\n## 读取结果复用\n")
emit("| 任务 | 本轮读取请求 | P11 跨轮命中次数 | P11 含跨轮命中的请求轮数 |")
emit("| --- | ---: | ---: | ---: |")
for k,(old,new) in s['by_case'].items():
    if new['cross_turn_hits']:
        emit(f"| {NAMES[k]} | {old['read_calls']} → {new['read_calls']} | {new['cross_turn_hits']} | {new['cross_turn_rounds']} |")
emit("\n## 复杂调研与多源调研合计\n")
header('重复')
for j,pair in enumerate(s['research_repeat'],1):row(str(j),pair)
row('合计',s['research_all'])
for k,title in [('time_pct','平均完成'),('token_pct','总 token'),('tools_pct','工具请求')]:
    lo,hi=s['research_bootstrap'][k]
    emit(f"\n两组调研{title}变化的 95% 配对重采样区间为 {lo:+.2f}% 至 {hi:+.2f}%。")
emit("\n## 重复间波动\n")
header('重复')
for j,pair in enumerate(s['by_repeat'],1):row(str(j),pair)
emit("\n| 指标 | P10 最小至最大 | P11 最小至最大 | P10 变异系数 | P11 变异系数 | 变化的 95% 重采样区间 |")
emit('| --- | ---: | ---: | ---: | ---: | ---: |')
for key,title,m in [('total','总 token','token_pct'),('tools','工具请求','tools_pct'),('seconds','完成均值','time_pct'),('first_visible_s','首段正文','first_pct'),('session_rate','完整成功率（%）','success_pp')]:
    v=s['variation'][key]
    interval=' 至 '.join(f'{y:+.2f}' for y in s['bootstrap'][m])+(' 个百分点' if m=='success_pp' else '%')
    emit('| '+' | '.join([title,*[f"{fmt(d['min'])} 至 {fmt(d['max'])}" for d in v],*[str(d['cv_pct'])+'%' for d in v],interval])+' |')

x,y=s['common']
emit(f"\n两版均通过的 {x['n']} 对请求，总 token 为 {x['total']:,} → {y['total']:,}（{y['total']/x['total']-1:+.1%}），完成均值为 {x['seconds']:.3f} → {y['seconds']:.3f} 秒。")
k,j,t=s['largest_turn_pair']
x,y=s['without_largest_pair']
emit(f"\n敏感性检查。去掉 P11 用量最高的请求及其 P10 配对（{NAMES[k]}第 {j} 次第 {t} 轮），剩余 {x['n']} 对的 token 为 {x['total']:,} → {y['total']:,}（{y['total']/x['total']-1:+.1%}）。该项仅用于解释波动，全部请求仍计入主结果。")
x,y=s['common_sessions']
emit(f"\n仅统计两版都完整通过的 {x['sessions']} 对会话，用量 {x['total']:,} → {y['total']:,} token（{y['total']/x['total']-1:+.1%}），工具调用 {x['tools']} → {y['tools']} 次。")
emit(f"\n五次中有 {s['stable_savings']} 次同时满足总 token 更少、成功任务数持平或提升。")
x,y=s['overall']
emit(f"\n五次均通过的场景数为 {s['five_pass'][0]}/24 → {s['five_pass'][1]}/24。未经格式复核的原始单轮通过为 {x['raw_ok']}/205 → {y['raw_ok']}/205，原始全程通过为 {s['strict_sessions'][0]}/120 → {s['strict_sessions'][1]}/120。[判分口径](README.md)列出复核规则。")
emit(f"\nP11 共执行 {y['calculationChecks']} 次分组求和校验，拦截 {y['calculationMismatches']} 次不一致提议，其中 {y['calculationCorrections']} 次在写入前纠正。金额核验补算 {y['rounding_retries']} 轮。循环保护触发 {y['toolLoopStopped']} 轮。循环题按实际调用序列和结果同时判分。")
counts=s["paired_sessions"]
emit(f"\n在 120 对相同任务中，两版均通过 {counts['both']} 对，P11 新增通过 {counts['gained']} 对，新增失败 {counts['lost']} 对，两版都未通过 {counts['neither']} 对。")
emit(f"\n计入失败成本后，每成功完成一段会话的平均 token 为 {x['total']/x['passed']:,.0f} → {y['total']/y['passed']:,.0f}。")
emit("\n## 逐题结果\n")
header('任务')
for k,t in NAMES.items():row(t,s['by_case'][k])
emit("\n## 同题五次的会话波动\n")
emit("总 token 和秒数范围按整段会话统计。变异系数为同题五次结果的样本标准差除以均值。\n")
emit("| 任务 | P10 总 token 范围 | P11 总 token 范围 | 用量变异系数 | P10 秒数范围 | P11 秒数范围 | 耗时变异系数 |")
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
