"""Recompute paired summaries and audit the acquisition of initially absent tools."""
import csv,json,statistics as st,re,tempfile
from collections import Counter,defaultdict
from pathlib import Path
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"agent-stress"))
from scenarios import NAMES,QUESTIONS,research_grade

GROUPS={'long':'长对话','files':'多轮文件操作','research':'复杂调研'}
def load(path):
    return [r for r in map(json.loads,Path(path+'.jsonl').read_text().splitlines()) if r['rep']]

def key(r):return (r['case'],r['rep'],r['turn'])
def activation(r):
    return ('补载并调用' if r['loaded_target'] else '补载未调用目标' if r['load'] else
                     '直接调用未展示工具' if r['unlisted'] else '未补载') if r['gap'] else ('首轮可用' if r['target'] else '常规轮次')

def prepare(r):
    r['raw_success']=r['success']
    if r['case']=='vendor' and r.get('finished') and not r.get('error'):
        # Only normalize grouped thousands in the proposed totals, never alter source files.
        def number(s):
            return re.sub(r'(?<=\d)[,， \u00a0\u202f](?=\d{3}(?!\d))','',s)
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)
            for name,content in r['state'].items():
                if name in ('bids.csv','fees.md','review.md','decision.md'):
                    (root/name).write_text(number(content) if name=='decision.md' else content)
            r['success']=research_grade('vendor',r['turn'],number(r['answer']),root,[])
    r['tools']=len(r['calls']);r['llm']=len(r['requests'])
    r['suite']=list(GROUPS.values())[list(NAMES).index(r['case'])//4]
    r['unlisted']=bool(set(r['target']) & set(r['direct']))
    r['loaded_target']=r['gap'] and r['load'] and r['expanded'] and r['followed']
    r['activation']=activation(r)
    r['effort']=r['requests'][0]['effort']
    assert r['total']==r['input']+r['output'] and all(q['total']==q['input']+q['output'] for q in r['requests'])
    assert all(q['model']=='qwen3.8-27b' for q in r['requests'])
    assert r['history']==(102 if r['suite']=='长对话' else 0)+2*(r['turn']-1)
    assert r['prompt']==QUESTIONS[r['case']][r['turn']-1]
    assert 'load_tools' not in r['prompt']
    return r

def read():
    rows=[prepare(r) for group in GROUPS for r in load(group)]
    expected={(k,rep,i) for k in NAMES for rep in (1,2) for i in range(1,len(QUESTIONS[k])+1)}
    assert len(rows)==len(expected)*2==112
    a,b=[{key(r):r for r in rows if r['arm']==side} for side in 'AB']
    assert set(a)==set(b)==expected
    for k in expected:
        assert a[k]['effort']==b[k]['effort']
        assert a[k]['position']!=b[k]['position'] and a[k]['position']!=a[(k[0],3-k[1],k[2])]['position']
    return rows

def group(rows):
    groups=defaultdict(list)
    for r in rows:groups[(r['case'],r['rep'],r['arm'])].append(r)
    return list(groups.values())

def summary(rows):
    sessions=group(rows)
    d={'n':len(rows),'ok':sum(r['success'] for r in rows),'sessions':len(sessions),
       'passed':sum(all(r['success'] for r in g) for g in sessions)}
    for k in ['input','output','total','llm','tools']:
        d[k]=sum(r[k] for r in rows)
    for k in ['seconds','first_text_s','first_model_s','first_visible_s','final_start_s']:
        vals=[r[k] for r in rows if r.get(k) is not None]
        d[k]=round(st.mean(vals),4) if vals else None
        d['median_'+k]=round(st.median(vals),4) if vals else None
    for k in ['toolLoopStopped','calculationChecks','calculationMismatches','reused','retry']:
        d[k]=sum(r.get(k,0) for r in rows)
    d['primary_result_chars']=sum(q['result_chars'] for r in rows for q in r['requests'] if q['stream'])
    d['project_queries']=sum(r['calls'].count('project_search') for r in rows)
    d['plans']=sum(bool(r['preambles']) for r in rows)
    d['median_s']=round(st.median(r['seconds'] for r in rows),4)
    d['median_tokens']=st.median(r['total'] for r in rows)
    d['empty']=sum(not r['answer'].strip() for r in rows)
    d['p90']=round(st.quantiles([r['seconds'] for r in rows],n=10,method='inclusive')[8],4)
    d['per_turn']=round(d['total']/len(rows),2)
    d['per_session']=round(sum(r['seconds'] for r in rows)/len(sessions),3)
    d['per_pass']=round(d['total']/d['ok'],1) if d['ok'] else None
    return d

def diagnostic(rows):
    z=[r for r in rows if r['target']]
    return dict(n=len(z),initial=sum(not r['gap'] for r in z),ok=sum(r['success'] for r in z),
                gaps=sum(r['gap'] for r in z),load=sum(r['load'] for r in z),
                expanded=sum(r['expanded'] for r in z),target=sum(r['loaded_target'] for r in z),
                completed=sum(r['loaded_target'] and r['success'] for r in z),
                direct=sum(r['unlisted'] for r in z),retry=sum(r.get('retry',False) for r in rows))

def probes(source='probe'):
    rows=load(source)
    assert {(r['case'],r['rep'],r['arm']) for r in rows} == {
        (case,rep,arm) for case in ('shortcuts','agenda','attachment','nickname') for rep in (1,2) for arm in 'AB'}
    assert len(rows)==16
    for r in rows:
        assert r.get("finished") and r["total"]==r["input"]+r["output"]
        r["tools"]=len(r["calls"])
        r["llm"]=len(r["requests"])
        r["unlisted"]=bool(set(r["target"]) & set(r["direct"]))
        r["loaded_target"]=r["gap"] and r["load"] and r["expanded"] and r["followed"]
        r["raw_success"]=r["success"]
        r["activation"]=activation(r)
        assert all(q["model"]=="qwen3.8-27b" for q in r["requests"])
        assert "load_tools" not in r["prompt"]
        if source=="blind":
            ref=next(x for x in load("probe") if (key(x),x["arm"])==(key(r),r["arm"]))
            assert r["prompt"]==ref["prompt"] and r["initial"]==ref["initial"]
        r["effort"]=r["requests"][0]["effort"]
        r["suite"]="补充测试"
    return rows

def save_csv(path,rows):
    fields='suite name case arm rep turn position timestamp history prompt effort initial target gap activation load expanded followed direct retry raw_success success seconds first_model_s first_text_s first_visible_s final_start_s preambles toolLoopStopped calculationChecks calculationMismatches reused total input output llm tools calls answer'.split()
    with open(path,'w',encoding='utf-8-sig',newline='') as file:
        writer=csv.DictWriter(file,fields,extrasaction='ignore');writer.writeheader()
        for r in rows:
            writer.writerow({k:', '.join(v) if isinstance(v,list) else v for k,v in r.items() if k in fields})

def sensitivity(rows):
    # Remove the matched session containing the largest individual turn across both arms.
    largest=max(rows,key=lambda r:r['total'])
    keep=[r for r in rows if (r['case'],r['rep'])!=(largest['case'],largest['rep'])]
    return dict(removed={k:largest[k] for k in ('case','name','rep','turn','arm','total','llm','tools')},
                overall=[summary([r for r in keep if r['arm']==a]) for a in 'AB'],
                suite=[summary([r for r in keep if r['arm']==a and r['suite']==largest['suite']]) for a in 'AB'])

def table(rows):
    def compare(part):
        return [summary([r for r in part if r['arm']==a]) for a in 'AB']
    return {title:compare([r for r in rows if title=='全部' or title==r['suite'] or title==r['name']])
            for title in ['全部',*GROUPS.values(),*NAMES.values()]}

def paired(rows):
    left,right=[{key(r):r for r in rows if r['arm']==s} for s in 'AB']
    output={}
    for k in ['total','seconds','tools','first_visible_s','final_start_s']:
        pairs=[(v[k],right[t][k]) for t,v in left.items() if v.get(k)!=None and right[t].get(k)!=None]
        output[k]=dict(faster=sum(y<x for x,y in pairs),tied=sum(x==y for x,y in pairs),n=len(pairs))
    return output

if __name__=='__main__':
    import sys
    rows=read()
    results=table(rows)
    for t,z in results.items():
        print(t,*[(x['ok'],x['passed'],x['total'],x['seconds'],x['tools']) for x in z])
    print('paired',paired(rows))
    for side in 'AB':
        part=[r for r in rows if r['arm']==side]
        print(side,diagnostic(part),'other loads',[(r['case'],r['turn']) for r in part if r['load'] and not r['gap']])
        print('failed',Counter((r['case'],r['turn']) for r in part if not r['success']))
    save_csv('details.csv',rows)
    stats=dict(results=results,sensitivity=sensitivity(rows),paired=paired(rows),targeted={side:diagnostic([r for r in rows if r['arm']==side]) for side in 'AB'})
    common={key(r) for r in rows}-{key(r) for r in rows if not r['success']}
    stats['common']=[summary([r for r in rows if key(r) in common and r['arm']==a]) for a in 'AB']
    for source, name in [('probe','probes'), ('blind','blind')]:
        if Path(source+'.jsonl').exists():
            z=probes(source)
            stats[name]={}
            for side in 'AB':
                arm=[r for r in z if r['arm']==side]
                stats[name][side]={**summary(arm),**diagnostic(arm)}
            save_csv(source+'.csv',z)
    Path('summary.json').write_text(json.dumps(stats,ensure_ascii=False,indent=2))
