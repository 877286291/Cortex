"""Summarize the paired run. No model calls. Run inside this directory."""
import csv
import json
import random
import statistics as st
from collections import Counter
from pathlib import Path
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'agent-ab'))
import cases
import workflows

titles = dict(zip([*cases.CASES,*workflows.CASES],
    '工单提取 今天星期几 库存计算 单位换算 日期推算 本轮附件 换话题 追问旧附件 指定路径读取 双文件对照 全文查找 单文件编辑 订单汇总交付 技能目录 项目资料引用 三步计划 缺失文件恢复 跨表汇总 修改长期记忆 技能摘要 多轮附件切换 并行子任务 多文件修改 更新任务清单'.split(),strict=True))
questions = cases.CASES | workflows.CASES

def read():
    rows=[]
    for path in ['runs','workflows']:
        for r in map(json.loads,Path(path+'.jsonl').read_text().splitlines()):
            if not r['rep']: continue
            r['effort']=r['requests'][0]['effort']
            assert r.get('finished') and not r.get('error')
            assert all(q['model']==r['requests'][0]['model'] and q['effort']==r['effort'] for q in r['requests'])
            assert r['effort'] in ['off','low','medium']
            assert r['total']==r['input']+r['output']
            assert all(q['total']==q['input']+q['output'] for q in r['requests'])
            r['suite']='常规' if r['case'] in cases.CASES else '工作流'
            r['pass']=r['success']
            # Chinese dates may include spaces between digits and 月/日.
            if r['case']=='skillrun':
                r['pass']=r.get('finished') and workflows.grade('skillrun',''.join(r['answer'].split()),None,[])
            r['tools']=len(r['calls'])
            r['top']=len(r['sse_tools'])
            r['llm']=len(r['requests'])
            r['initial_schemas']=len(r['requests'][0]['visible'])
            for key in ('schema_chars','result_chars'):
                r[key]=sum(q[key] for q in r['requests'])
            r['name']=titles[r['case']]
            rows.append(r)
    assert len({r['requests'][0]['model'] for r in rows})==1
    assert len(rows)==4*len(questions)
    assert {(r['case'],r['rep'],r['arm']) for r in rows}=={(k,i,a) for k in questions for i in (1,2) for a in 'AB'}
    for case in questions:
        for arm in 'AB':
            assert {r['position'] for r in rows if r['case']==case and r['arm']==arm}=={1,2}
    return rows

def summary(rows):
    for group in ('常规','工作流','all'):
        print(group)
        y=[[r for r in rows if r['arm']==a and (group=='all' or r['suite']==group)] for a in 'AB']
        assert [(r['case'],r['rep']) for r in y[0]]==[(r['case'],r['rep']) for r in y[1]]
        assert [r['effort'] for r in y[0]]==[r['effort'] for r in y[1]]
        for metric in ['initial_schemas','schema_chars','result_chars','first_model_s','first_text_s','seconds','input','output','total','tools','top','llm','success','pass']:
            a,b=[[r[metric] for r in arm] for arm in y]
            print(metric,'sum',round(sum(a),4),round(sum(b),4),'mean',round(st.mean(a),4),round(st.mean(b),4),
                  'P50',round(st.median(a),4),round(st.median(b),4),'Δ%',round(100*(sum(b)/sum(a)-1),2),
                  'lower',sum(j<i for i,j in zip(a,b)))
            if metric=='seconds':
                print('p90', [st.quantiles(v,n=10,method='inclusive')[8] for v in (a,b)])
    for a in 'AB':
        z=[r for r in rows if r['arm']==a]
        print(a,'effort',Counter(r['effort'] for r in z),'reuse',sum(r['reused'] for r in z))
        print(a,'tools',Counter(n for r in z for n in r['calls']))
        print(a,'reasoning tokens',sum(q['reasoning'] or 0 for r in z for q in r['requests']))
        print(a,'failed',[(r['name'],r['rep'],r['answer']) for r in z if not r['pass']])
    for k,title in titles.items():
        z=[r for r in rows if r['case']==k]
        print(title,*[tuple(round(st.mean(r[m] for r in z if r['arm']==a),3) for a in 'AB') for m in ('seconds','tools','total','pass')])
    for metric in ('seconds','first_model_s','total','tools'):
        rng=random.Random(91825)
        pairs=[tuple(sum(r[metric] for r in rows if r['arm']==a and r['case']==k) for a in 'AB') for k in titles]
        changes=[]
        for _ in range(10000):
            a,b=zip(*rng.choices(pairs,k=len(pairs)))
            if sum(a):changes.append(100*(sum(b)/sum(a)-1))
        ci=st.quantiles(changes,n=40,method='inclusive')
        print(metric,'case bootstrap',round(ci[0],1),round(ci[-1],1))

if __name__=='__main__':
    rows=read()
    summary(rows)
    with open('details.csv','w',encoding='utf-8-sig',newline='') as f:
        fields=['suite','case','name','rep','arm','position','timestamp','effort','seconds','first_model_s','first_text_s','initial_schemas','schema_chars','result_chars','reused','tools','top','llm','input','output','total','success','pass','calls','answer']
        w=csv.DictWriter(f,fieldnames=fields,extrasaction='ignore')
        w.writeheader()
        for r in rows:
            w.writerow({**r,'calls':', '.join(r['calls']),'answer':r['answer'].strip()})
