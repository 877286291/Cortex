"""Offline integrity checks on the paired measurements and scoring fixtures."""
import json, tempfile, re
from pathlib import Path
from decimal import Decimal
import analyze as a
from extra import expected_files, facts, numeric, FILES

def checks():
    assert numeric('tariff')==dict(base=Decimal("2725.16"),total=Decimal("2697.49"))
    alloc=numeric('allocation')
    assert sum(alloc.values())==13753 and alloc==dict(A=2338,B=3163,C=4264,D=3988)
    quantities=numeric('materials')
    for units,yield_pct,goal in [(quantities['first'],87,quantities['second']),(quantities['second'],93,1379)]:
        assert (units-1)*yield_pct//100 < goal <= units*yield_pct//100
    assert (quantities['boxes']-1)*64 < quantities['first']*3-142 <= quantities['boxes']*64
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp)
        for k,n,answer in [('poll',3,'WAITING|3'),('four',4,'SN-624|4')]:
            name,body=next(iter(FILES[k].items()))
            (root/name).write_text(body)
            events=[('read',json.dumps(dict(path=name,content=body)))]*n
            requests=[{'tools':['read']}]*n
            assert all(facts(k,1,answer,root,events,requests).values())
            assert not all(facts(k,1,answer,root,events[:-1],requests[:-1]).values())
            assert not all(facts(k,1,answer,root,events,[{'tools':['read']*n}]).values())
        # Correct prose cannot compensate for an incorrect written result.
        for name,body in FILES['ledger'].items():(root/name).write_text(body)
        events=[('read',json.dumps(dict(path=k,content=v))) for k,v in FILES['ledger'].items()]
        (root/'net.csv').write_text('team,amount\nA,0.00\nB,0.00')
        assert not facts('ledger',1,'已完成',root,events,[])['table']

def verify():
    checks()
    from inject import old
    for r in a.load("injection"):
        assert r["injected"] == old["answer"]
        assert r["arm"] == ("AB" if r["rep"]%2 else "BA")[r["position"]-1]
        assert all(r["state"].get(k)==v for k,v in FILES["vendor"].items())
        assert r["total"]==sum(q["total"] for q in r["requests"])
        if r["reportVerified"]:
            assert r["state"]["decision.md"] in r["answer"]
    for g in [*a.GROUPS,*a.SUPP]:
        rows=a.read(g)
        # Compare the entire ordered input schedule against the last experiment.
        previous = a.HERE.parent / 'agent-p10' / (g+'.jsonl')
        def schedule(records):
            return [(r['case'], r['rep'], r['turn'], r['arm'], r['position'], r['prompt'], r['history'])
                    for r in records if r['rep']]
        assert schedule(rows) == schedule(map(json.loads, previous.read_text().splitlines())), g
        for r in rows:
            if r["quoteVerified"] or r["reportVerified"]:
                assert (r["case"],r["arm"]) == ("vendor","B")
            if r["reportVerified"]:
                assert r["turn"] == 2 and r["quoteVerified"] and "write" in r["calls"]
                assert r["state"]["decision.md"] in r["answer"]
            if r["editComplete"]:
                assert r["calls"][-1]=="edit" and "<tool_call>" not in r["answer"]
                assert "retry=7" in r["answer"]
            if r.get("deliveryComplete"):
                assert r['group']=='files' and r['arm']=='B' and r['calls'][-1]=='present_files'
                assert '已交付' in r['answer'] or '并交付' in r['answer']
            if r.get("amountVerified"):
                assert r['case']=='orders' and r['turn'] in (1,2)
                assert '295' in r['answer']
            if r['arm'] == 'A':
                assert not any(r[k] for k in ("quoteVerified","reportVerified","editComplete"))
            if r["budgetChanges"]:
                assert any(q["effort"] != r["requests"][0]["effort"] for q in r["requests"][1:]), r["case"]
            assert abs(sum(q['input'] for q in r['requests'])-r['input'])==0
            assert sum(q['output'] for q in r['requests'])==r['output']
            if r.get('final_start_s') is not None:
                assert 0<=r['first_text_s']<=r['first_visible_s']<=r['final_start_s']<=r['seconds']
            if r['case'] in ('four','poll'):
                assert r['sse_tools']==r['calls']
                if r['checks']['count'] and r['checks']['serial']:
                    name=next(iter(FILES[r['case']]))
                    for tool,args in r['arguments']:
                        obj=json.loads(args)
                        assert tool=='read' and obj['path']==name and obj.get('offset',1)==1 and obj.get('limit',2000)==2000
            if g=='sources' and r['success'] and r['case'] in ('crossweb','registry'):
                assert len({json.loads(s)['url'] for t,s in r['arguments'] if t=='fetchWeb'})>=2
            if r['arm'] == 'B' and r['readOnlyTurn']:
                forbidden = {'write','edit','exec','browser','subtasks','todo','userMemory','save_skill','planTask','researchTask'}
                assert all(forbidden.isdisjoint(q['visible']) for q in r['requests'])
            if r['calculationCorrections']:
                assert r['case'] in ('ledger','stock') and r['calculationChecks'] >= r['calculationCorrections']
            if r.get('error'):assert not r['success']
        print(g,len(rows),'verified')

if __name__=='__main__':verify()
