"""Recompute paired summaries and audit the acquisition of initially absent tools."""
import csv,json,statistics as st,re,tempfile
from collections import Counter,defaultdict
from pathlib import Path
from scenarios import NAMES,QUESTIONS,research_grade

GROUPS={'long':'长对话','files':'多轮文件操作','research':'复杂调研'}
def load(path):
    return [r for r in map(json.loads,Path(path+'.jsonl').read_text().splitlines()) if r['rep']]

def key(r):return (r['case'],r['rep'],r['turn'])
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
    r['activation']=('补载并调用' if r['loaded_target'] else '补载未调用目标' if r['load'] else
                     '直接调用未展示工具' if r['unlisted'] else '未补载') if r['gap'] else '非缺口题'
    r['effort']=r['requests'][0]['effort']
    assert r['total']==r['input']+r['output'] and all(q['total']==q['input']+q['output'] for q in r['requests'])
    assert all(q['model']=='qwen3.8-27b' for q in r['requests'])
    assert r['history']==(102 if r['suite']=='长对话' else 0)+2*(r['turn']-1)
    assert r['prompt']==QUESTIONS[r['case']][r['turn']-1]
    assert 'load_tools' not in r['prompt']
    return r

def read(blind=True):
    rows=[prepare(r) for group in GROUPS for r in load(group)]
    expected={(k,rep,i) for k in NAMES for rep in (1,2) for i in range(1,len(QUESTIONS[k])+1)}
    assert len(rows)==len(expected)*2==112
    a,b=[{key(r):r for r in rows if r['arm']==side} for side in 'AB']
    assert set(a)==set(b)==expected
    for k in expected:
        assert a[k]['effort']==b[k]['effort']
        assert a[k]['position']!=b[k]['position'] and a[k]['position']!=a[(k[0],3-k[1],k[2])]['position']
    extra=[prepare(r) for r in load('blind')] if blind else []
    if blind:
        assert {key(r) for r in extra}=={k for k,r in b.items() if r['gap']}
        assert all(r['initial']==b[key(r)]['initial'] and r['effort']==b[key(r)]['effort'] and r['arm']=='C' for r in extra)
    return rows,extra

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
    for k in ['seconds','first_text_s','first_model_s']:
        vals=[r[k] for r in rows if r.get(k) is not None]
        d[k]=round(st.mean(vals),4) if vals else None
    d['p90']=round(st.quantiles([r['seconds'] for r in rows],n=10,method='inclusive')[8],4)
    d['per_turn']=round(d['total']/len(rows),2)
    d['per_session']=round(sum(r['seconds'] for r in rows)/len(sessions),3)
    d['per_pass']=round(d['total']/d['ok'],1) if d['ok'] else None
    return d

def missing(rows):
    gaps=[r for r in rows if r['gap']]
    return dict(n=len(gaps),load=sum(r['load'] for r in gaps),expanded=sum(r['expanded'] for r in gaps),
                target=sum(r['loaded_target'] for r in gaps),completed=sum(r['loaded_target'] and r['success'] for r in gaps),
                direct=sum(r['unlisted'] for r in gaps),ok=sum(r['success'] for r in gaps))

def save_csv(path,rows):
    fields='suite name case arm rep turn position timestamp history prompt effort initial target gap activation load expanded followed direct raw_success success seconds first_model_s first_text_s total input output llm tools calls answer'.split()
    with open(path,'w',encoding='utf-8-sig',newline='') as file:
        writer=csv.DictWriter(file,fields,extrasaction='ignore');writer.writeheader()
        for r in rows:
            writer.writerow({k:', '.join(v) if isinstance(v,list) else v for k,v in r.items() if k in fields})

def table(rows):
    def compare(part):
        return [summary([r for r in part if r['arm']==a]) for a in 'AB']
    return {title:compare([r for r in rows if title=='全部' or title==r['suite'] or title==r['name']])
            for title in ['全部',*GROUPS.values(),*NAMES.values()]}

def paired(rows):
    left,right=[{key(r):r for r in rows if r['arm']==s} for s in 'AB']
    return {k:dict(faster=sum(right[t][k]<v[k] for t,v in left.items()),tied=sum(right[t][k]==v[k] for t,v in left.items()))
            for k in ['total','seconds','tools']}

if __name__=='__main__':
    import sys
    rows,extra=read('--main' not in sys.argv)
    results=table(rows)
    for t,z in results.items():
        print(t,*[(x['ok'],x['passed'],x['total'],x['seconds'],x['tools']) for x in z])
    print('paired',paired(rows))
    for side in 'ABC':
        part=[r for r in rows+extra if r['arm']==side]
        print(side,missing(part),'other loads',[(r['case'],r['turn']) for r in part if r['load'] and not r['gap']])
        print('failed',Counter((r['case'],r['turn']) for r in part if not r['success']))
    save_csv('details.csv',rows)
    if extra:save_csv('blind.csv',extra)
    stats=dict(results=results,paired=paired(rows),missing={side:missing([r for r in rows+extra if r['arm']==side]) for side in 'BC'})
    Path('summary.json').write_text(json.dumps(stats,ensure_ascii=False,indent=2))
