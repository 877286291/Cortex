"""Compare pre/post follow-up parser outputs on all unchanged groups."""
import asyncio, json, subprocess, shutil, tempfile, importlib.util
from pathlib import Path

HERE=Path(__file__).resolve().parent
SRC=HERE.parents[1]/'backend/cortex'

def load(src,name):
    spec=importlib.util.spec_from_file_location(name,src/'tools/unit_calc.py')
    mod=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.calculator

async def run(tmp):
    shutil.copytree(SRC,tmp,ignore=shutil.ignore_patterns('__pycache__'))
    for args in [['-i',str(HERE/'before.patch')],['-R','-i',str(HERE/'pilot/before.patch')]]:
        subprocess.run(['patch','-s','--batch','--fuzz=0','-p1',*args],cwd=tmp,check=True)
    assert [str(f.relative_to(SRC)) for f in SRC.rglob('*.py')
            if (tmp/f.relative_to(SRC)).read_bytes()!=f.read_bytes()]==['tools/unit_calc.py']
    old,new=load(tmp,'earlier'),load(SRC,'later')
    assert old.description==new.description and old.args==new.args
    async def attempt(tool,args):
        try:return await tool.ainvoke(json.loads(args))
        except ValueError as exc:return {'error':str(exc)}
    count=0
    for g in ('long','files','research','loop','sources','probe','blind'):
        for r in map(json.loads,open(g+'.jsonl')):
            for t,raw in r['arguments']:
                if t=='calculator' and r['arm']=='B':
                    assert await attempt(old,raw)==await attempt(new,raw)
                    count+=1
    print(count,'unchanged calls verified')
    failures=[]
    for r in map(json.loads,open(HERE/'pilot/calc.jsonl')):
        for t,raw in r['arguments']:
            if t=='calculator':
                prev=await attempt(old,raw)
                if 'error' in prev:
                    failures.append([r['arm'],r['rep'],r['case'],prev,await attempt(new,raw)])
    Path('compatibility.json').write_text(json.dumps(failures,ensure_ascii=False,indent=2))
    print(len(failures),'replayed',sum('error' in e[-1] for e in failures),'still failing')

with tempfile.TemporaryDirectory() as d:
    asyncio.run(run(Path(d)/'old'))
