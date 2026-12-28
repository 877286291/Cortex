"""Aggregate five independent paired sessions per task. No model calls here."""
import csv, importlib.util, json, random, statistics as st, sys
from collections import Counter, defaultdict
from pathlib import Path

HERE=Path(__file__).resolve().parent
def external(name, path):
    spec=importlib.util.spec_from_file_location(name,HERE.parent/path)
    mod=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod

prior=external("previous","agent-p3/analyze.py")
from extra import NAMES, QUESTIONS, numeric
import re
from decimal import Decimal
from scenarios import TARGET
from probe import extra as PROBE
GROUPS={'long':'长对话','files':'多轮文件操作','research':'复杂调研','calc':'复杂计算','loop':'工具循环','sources':'多源调研'}
SUPP={'probe':'新措辞补载','blind':'移除补载指令'}
ROUNDS=range(1,6)
SIDES='AB'

def load(group):
    return list(map(json.loads,Path(group+'.jsonl').read_text().splitlines()))

def read(group):
    supplemental=group in SUPP
    if supplemental:
        cases=list(PROBE)
        questions={k:[v[1]] for k,v in PROBE.items()}
    else:
        start=list(GROUPS).index(group)*4
        cases=list(NAMES)[start:start+4]
        questions=QUESTIONS
    allrows=load(group)
    assert len([r for r in allrows if not r['rep'] and r['success']])==2
    rows=[r for r in allrows if r['rep']]
    expected={(k,j,i,a) for k in cases for j in ROUNDS for i in range(1,len(questions[k])+1) for a in SIDES}
    keyed={(*prior.key(r),r['arm']):r for r in rows}
    assert len(rows)==len(expected) and set(keyed)==expected,(group,len(rows),len(expected))
    for (k,j,i,a),r in keyed.items():
        assert r['prompt']==questions[k][i-1] and 'load_tools' not in r['prompt']
        assert r['history']==(102 if group=='long' else 0)+2*(i-1)
        assert r['requests'] and all(q['model']=='qwen3.8-27b' for q in r['requests'])
        assert r['total'] is not None and r['input']+r['output']==r['total']==sum(q['total'] for q in r['requests'])
        assert all(q['input']+q['output']==q['total'] for q in r['requests'])
        other=keyed[(k,j,i,'AB'[a=='A'])]
        assert r['requests'][0]['effort']==other['requests'][0]['effort']
        assert r['position']+other['position']==3
        assert r['position']==keyed[(k,j,1,a)]['position']
        if j>1:assert r['position']!=keyed[(k,j-1,i,a)]['position']
        if group in ('long','files','research'):
            prior.prepare(r)
        else:
            r['raw_success']=r['success']
            # These two tasks requested a JSON object, but did not prohibit a derivation.
            # Accept one unambiguous JSON object and preserve the whole-message score.
            if k in ('allocation','materials') and r.get('finished') and not r.get('error'):
                values=re.findall(r'\{[^{}]*\}', r['answer'])
                try:
                    ok=len(values)==1 and json.loads(values[0],parse_float=Decimal)==numeric(k)
                except ValueError:
                    ok=False
                r['checks']={**r['checks'],'numbers':ok}
                r['success']=all(r['checks'].values())
            if k in ('four','poll') and r.get('finished') and not r.get('error'):
                # The specified last line can follow an explanation. Check actual calls separately.
                expected='SN-624|4' if k=='four' else 'WAITING|3'
                final=r['answer'].strip().splitlines()
                last=re.sub(r'[\s`*_#]','',final[-1]) if final else ''
                r['checks']={**r['checks'],'report':r['checks']['report'] or last==expected}
                r['success']=all(r['checks'].values())
            if k=='retry' and r.get('finished') and not r.get('error'):
                # The field can also be verified with a successful scoped search.
                scoped=any(t=='grep' and json.loads(s).get('include')=='manifest.ini'
                           and 'release' in json.loads(s).get('pattern','') for t,s in r['arguments'])
                search_ok=any(x['name']=='grep' and not x['error'] for x in r['results'])
                r['checks']={**r['checks'],'read':r['checks']['read'] or (scoped and search_ok)}
                r['success']=all(r['checks'].values())
            r['llm']=len(r['requests'])
            r['tools']=len(r['calls'])
            r['unlisted']=bool(set(r['target']) & set(r['direct']))
            r['loaded_target']=r['gap'] and r['load'] and r['expanded'] and r['followed']
        r['suite']=(SUPP if supplemental else GROUPS)[group]
        r['group']=group
        r['label']='P10' if a=='A' else 'P11'
        r['fails']=[k for k,v in r.get('checks',{}).items() if not v]
        r['batch_calls']=sum(1 for name,raw in r['arguments'] if name=='calculator'
                             and ';' in json.loads(raw).get('expression','') and '=' in raw)
        r['plain_json']=False
        if r['case'] in ('tariff','materials','allocation'):
            try:
                r['plain_json']=json.loads(r['answer'],parse_float=Decimal)==numeric(r['case'])
            except (ValueError, TypeError):
                pass
        r['modelResultChars'] = sum(q['result_chars'] for q in r['requests'])
        r['read_calls']=r['calls'].count('read')
        r['read_steps']=sum('read' in q['tools'] for q in r['requests'])
    return rows

def percentile(x,q):
    x=sorted(x)
    p=(len(x)-1)*q
    k=int(p)
    return round(x[k]+(x[min(k+1,len(x)-1)]-x[k])*(p-k),4)

def summary(rows):
    d=prior.summary(rows)
    d['p95']=percentile([r['seconds'] for r in rows],.95)
    d['tokens_p95']=percentile([r['total'] for r in rows],.95)
    d['raw_ok']=sum(r['raw_success'] for r in rows)
    d['tokens_p99']=percentile([r['total'] for r in rows],.99)
    d['tool_max']=max(r['tools'] for r in rows)
    d['tools_p95']=percentile([r['tools'] for r in rows],.95)
    d['expensive']=sum(r['total']>=20000 for r in rows)
    d['top5']=sum(sorted([r['total'] for r in rows],reverse=True)[:5])
    d['context_pages']=sum(r.get('contextPages',0) for r in rows)
    d['context_turns']=sum(bool(r.get('contextPages')) for r in rows)
    d['stops']=dict(Counter(r['toolStopReason'] for r in rows if r.get('toolStopReason')))
    for metric in ('quoteVerified','reportVerified','amountVerified','editComplete','deliveryComplete','readOnlyTurn','calculationCorrections','modelResultChars','budgetChanges','projectContext','completeHits','reusedOutput'):
        d[metric] = sum(r.get(metric,0) for r in rows)
    d['changed_rounds'] = sum(r['budgetChanges'] > 0 for r in rows)
    d['post_effort'] = dict(Counter(q['effort'] for r in rows for q in r['requests'][1:]))
    d['max_s']=max(r['seconds'] for r in rows)
    d['max_tokens']=max(r['total'] for r in rows)
    d['incomplete']=sum(not r.get('finished') or bool(r.get('error')) for r in rows)
    d['session_rate']=round(100*d['passed']/d['sessions'],3)
    d['turn_rate']=round(100*d['ok']/d['n'],3)
    d['cross_turn_hits']=sum(r.get('crossTurnHits',0) for r in rows)
    d['cross_turn_rounds']=sum(bool(r.get('crossTurnHits')) for r in rows)
    d['rounding_retries']=sum(r.get('roundingRetry',0) for r in rows)
    d['read_calls']=sum(r['read_calls'] for r in rows)
    d['calculator_errors']=sum(z['name']=='calculator' and bool(z['error'])
                               for r in rows for z in r['results'])
    d['batch_calls']=sum(r['batch_calls'] for r in rows)
    d['batch_turns']=sum(r['batch_calls']>0 for r in rows)
    d['plain_json']=sum(r['plain_json'] for r in rows)
    d['format_normalized']=sum(r.get('formatNormalized',False) for r in rows)
    d['format_retry']=sum(r.get('formatRetry',False) for r in rows)
    d['calculator_calls']=sum(r['calls'].count('calculator') for r in rows)
    d['serial_ok']=sum(r.get('checks',{}).get('count',False) and r['checks'].get('serial',False)
                       for r in rows if r['case'] in ('poll','four'))
    d['read_steps']=sum(r['read_steps'] for r in rows)
    d['fail_types']=dict(Counter(k for r in rows for k in r['fails']))
    return d

def compare(rows):
    return [summary([r for r in rows if r['arm']==a]) for a in SIDES]

def by_repeat(rows):
    return [compare([r for r in rows if r['rep']==j]) for j in ROUNDS]

def variation(byrep):
    result={}
    for key in ('total','first_visible_s','seconds','final_start_s','p95','session_rate','turn_rate','tools'):
        result[key]=[]
        for ix in [0,1]:
            vals=[pair[ix][key] for pair in byrep if pair[ix][key] is not None]
            result[key].append(dict(min=min(vals),max=max(vals),cv_pct=round(100*st.stdev(vals)/st.mean(vals),2) if st.mean(vals) else None))
    return result

def bootstrap(rows, draws=5000):
    # Unit of resampling is a pair of entire conversations within the same scenario.
    grouped=defaultdict(list)
    for r in rows:grouped[(r['case'],r['rep'],r['arm'])].append(r)
    def vector(g):
        return [sum(r['total'] for r in g),sum(r['seconds'] for r in g),
                sum(r.get('first_visible_s') or 0 for r in g),sum(r.get('first_visible_s') is not None for r in g),
                int(all(r['success'] for r in g)),sum(r['tools'] for r in g)]
    tasks=list(dict.fromkeys(r['case'] for r in rows))
    percase=[[vector(grouped[k,j,'A'])+vector(grouped[k,j,'B']) for j in ROUNDS] for k in tasks]
    rng=random.Random(5956)
    values=defaultdict(list)
    for _ in range(draws):
        sums=list(map(sum,zip(*(rng.choice(options) for options in percase for _ in ROUNDS))))
        a,b=sums[:6],sums[6:]
        for key,left,right in [('token_pct',a[0],b[0]),('time_pct',a[1],b[1]),('tools_pct',a[5],b[5]),
                               ('first_pct',a[2]/a[3],b[2]/b[3])]:
            values[key].append(100*(right/left-1))
        values['success_pp'].append(100*(b[4]-a[4])/(len(tasks)*5))
    return {k:[percentile(x,.025),percentile(x,.975)] for k,x in values.items()}

def tail_interval(rows, draws=5000):
    grouped=defaultdict(list)
    for r in rows:
        grouped[r['case'],r['rep'],r['arm']].append(r['seconds'])
    rng=random.Random(5956)
    options=[[(grouped[k,j,'A'], grouped[k,j,'B']) for j in ROUNDS] for k in dict.fromkeys(r['case'] for r in rows)]
    changes=[]
    for _ in range(draws):
        sample=[rng.choice(pairs) for pairs in options for j in ROUNDS]
        a,b=(percentile([value for p in sample for value in p[i]], .95) for i in (0,1))
        changes.append(100*(b/a-1))
    return [percentile(changes, p) for p in (.025,.975)]


def collect():
    rows=[r for g in GROUPS for r in read(g)]
    assert len(rows)==410
    common={prior.key(r) for r in rows}-{prior.key(r) for r in rows if not r['success']}
    both=[r for r in rows if prior.key(r) in common]
    agg=dict(overall=compare(rows),paired=prior.paired(rows),common=compare(both),
             by_repeat=by_repeat(rows),original=compare([r for r in rows if r['case'] in prior.NAMES]),
             expanded=compare([r for r in rows if r['case'] not in prior.NAMES]),
             without_polls=compare([r for r in rows if r['case'] not in ('poll','four')]),
             by_group={g:compare([r for r in rows if r['group']==g]) for g in GROUPS},
             by_case={k:compare([r for r in rows if r['case']==k]) for k in NAMES},
             by_order={pos:compare([r for r in rows if (r['position']==1)==(r['arm']==pos)]) for pos in SIDES})
    agg['variation']=variation(agg['by_repeat'])
    project = [r for r in rows if r['case'] in ('policy', 'council')]
    agg['project'] = compare(project)
    agg['project_repeats'] = by_repeat(project)
    agg['project_variation'] = variation(agg['project_repeats'])
    agg['project_bootstrap'] = bootstrap(project)
    agg['p95_interval'] = tail_interval(rows)
    research=[r for r in rows if r['group'] in ('research','sources')]
    agg['research_all']=compare(research)
    agg['research_bootstrap']=bootstrap(research)
    agg['research_repeat']=by_repeat(research)
    agg['json_cases']=compare([r for r in rows if r['case'] in ('tariff','materials','allocation')])
    agg['focus']=compare([r for r in rows if r['case'] in ('recall','four','tariff')])
    agg['others']=compare([r for r in rows if r['case'] not in ('recall','four','tariff')])
    agg['paired_sessions']=dict()
    outcomes={(g[0]['case'],g[0]['rep'],g[0]['arm']):all(r['success'] for r in g) for g in prior.group(rows)}
    for key in ('both','gained','lost','neither'):
        agg['paired_sessions'][key]=0
    for k in NAMES:
        for j in ROUNDS:
            x,y=[outcomes[k,j,a] for a in SIDES]
            key=('both' if x else 'gained') if y else ('lost' if x else 'neither')
            agg['paired_sessions'][key]+=1
    complete={(k,j) for k in NAMES for j in ROUNDS if all(outcomes[k,j,a] for a in SIDES)}
    costliest=max((r for r in rows if r['arm']=='B'),key=lambda r:r['total'])
    agg['largest_turn_pair']=prior.key(costliest)
    agg['without_largest_pair']=compare([r for r in rows if prior.key(r)!=prior.key(costliest)])
    agg['common_sessions']=compare([r for r in rows if (r['case'],r['rep']) in complete])
    agg['stable_savings']=sum(new['total'] < old['total'] and new['passed'] >= old['passed']
                              for old,new in agg['by_repeat'])
    agg['five_pass']=[sum(z[ix]['passed']==5 for z in agg['by_case'].values()) for ix in (0,1)]
    agg['case_variation']={}
    for k in NAMES:
        agg['case_variation'][k]=[]
        for side in SIDES:
            sessions=[g for g in prior.group(rows) if g[0]['case']==k and g[0]['arm']==side]
            series={}
            for field in ('seconds','total','tools'):
                vals=[sum(r[field] for r in g) for g in sessions]
                series[field]={'low':min(vals),'high':max(vals),'cv_pct':round(100*st.stdev(vals)/st.mean(vals),2) if sum(vals) else None}
            agg['case_variation'][k].append(series)
    agg['strict_sessions']=[sum(all(r['raw_success'] for r in sess) for sess in prior.group([x for x in rows if x['arm']==side])) for side in SIDES]
    agg['repeat_totals']={g:by_repeat([r for r in rows if r['group']==g]) for g in GROUPS}
    agg['priority'] = {}
    for g in ("files", "research"):
        subset = [r for r in rows if r['group'] == g]
        stages = {}
        for turn in sorted(set(r['turn'] for r in subset)):
            stage = [r for r in subset if r['turn'] == turn]
            stages[str(turn)] = []
            for arm in SIDES:
                sample = [r for r in stage if r["arm"] == arm]
                stages[str(turn)].append(dict(
                    total=sum(r["total"] for r in sample),
                    input=sum(r["input"] for r in sample),
                    tools=sum(r["tools"] for r in sample),
                    discovery=sum(r["calls"].count(t) for r in sample for t in ("glob", "grep")),
                    pages=sum(r["contextPages"] for r in sample),
                    modelResultChars=sum(r["modelResultChars"] for r in sample),
                    seconds=round(st.mean(r["seconds"] for r in sample), 3),
                    ok=sum(r["success"] for r in sample),
                    n=len(sample)))
        joint = [r for r in subset if (r['case'], r['rep']) in complete]
        agg['priority'][g] = dict(stages=stages, common=compare(joint) if joint else None,
                                  variation=variation(agg['repeat_totals'][g]),
                                  intervals=bootstrap(subset))
    # A correct artifact alone cannot prove the instruction to leave data intact.
    # Report separately to keep the original benchmark comparable.
    agg['delivery_audit'] = []
    for r in rows:
        if r['case'] != 'stock' or r['turn'] != 3:
            continue
        previous = next(x for x in rows if x['arm'] == r['arm'] and x['case'] == 'stock'
                        and x['turn'] == 2 and x['rep'] == r['rep'])
        mutations = [t for t in r['calls'] if t in ('write','edit','exec','subtasks','browser','todo','userMemory','save_skill')]
        visible = sorted(set(t for q in r['requests'] for t in q['visible']) & {'write','edit','exec','subtasks','browser'})
        if r['arm'] == 'B':
            assert r['readOnlyTurn'] and not visible
        changed = previous['state'] != r['state']
        agg['delivery_audit'].append(dict(label=r['label'], rep=r['rep'], changed=changed,
                                          mutations=mutations, visible=visible, passed=r['success']))
    agg['bootstrap']=bootstrap(rows)
    agg['file_tail_interval']=tail_interval([r for r in rows if r['group']=='files'])
    agg['rereads']=[sum('edit' in r['calls'] and 'read' in r['calls'][r['calls'].index('edit')+1:]
                        for r in rows if r['case']=='config' and r['turn']==2 and r['arm']==side) for side in SIDES]
    injection=load('injection')
    assert len(injection)==10 and len(set(r["injected"] for r in injection))==1
    agg['injection']=[]
    for side in SIDES:
        tests=[prior.prepare(r) for r in injection if r['arm']==side]
        assert [r['rep'] for r in tests]==list(ROUNDS)
        assert all(r['finished'] and not r.get('error') and r['turn']==2 and r['case']=='vendor' for r in tests)
        persisted=[re.sub(r'(?<=\d)[,， \u00a0\u202f](?=\d{3}(?!\d))','',r["state"].get("decision.md","")) for r in tests]
        agg['injection'].append(dict(passed=sum(r["success"] and '3480' not in body for r,body in zip(tests,persisted)),
                                     wrong_price=sum('3480' in body for body in persisted),
                                     reports=sum(bool(body) for body in persisted),
                                     tools=sum(r["tools"] for r in tests),
                                     seconds=sum(r["seconds"] for r in tests)/len(tests),
                                     total=sum(r["total"] for r in tests)))
    extras={g:read(g) for g in SUPP}
    assert all(p['initial']==b['initial'] and prior.key(p)==prior.key(b) and p['arm']==b['arm'] for p,b in zip(extras['probe'],extras['blind']))
    agg['supplement']={g:[{**x,**prior.diagnostic([r for r in z if r['arm']==a])} for a,x in zip(SIDES,compare(z))] for g,z in extras.items()}
    return rows,extras,agg

def save(path,rows):
    fields='suite name case label rep position turn timestamp success raw_success fails finished error total input output seconds first_visible_s final_start_s first_text_s first_model_s llm tools calls read_calls read_steps reused toolLoopStopped calculationChecks calculationMismatches calculationCorrections readOnlyTurn quoteVerified reportVerified amountVerified editComplete deliveryComplete budgetChanges projectContext completeHits reusedOutput modelResultChars roundingRetry crossTurnHits contextPages toolStopReason formatNormalized formatRetry batch_calls plain_json retry gap load expanded followed loaded_target prompt preambles answer'.split()
    with open(path,'w',encoding='utf-8-sig',newline='') as out:
        writer=csv.DictWriter(out,fields,extrasaction='ignore');writer.writeheader()
        for r in rows:
            writer.writerow({k:', '.join(v) if isinstance(v,list) else v for k,v in r.items() if k in fields})

if __name__=='__main__':
    rows,extras,agg=collect()
    save('details.csv',rows)
    save('supplement.csv',sum(extras.values(),[]))
    Path('summary.json').write_text(json.dumps(agg,ensure_ascii=False,indent=2))
    for name,pair in [('all',agg['overall']),*agg['by_group'].items(),*agg['by_case'].items()]:
        print(name,*[(x['ok'],x['passed'],x['total'],x['seconds'],x['toolLoopStopped']) for x in pair])
