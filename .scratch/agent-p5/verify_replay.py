"""Check the scope of the calculator hotfix without contacting a model."""
import asyncio
import importlib.util
import json
from pathlib import Path
import shutil
import re
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
CURRENT = HERE.parents[1]/'backend/cortex'


def calculator(root, name):
    spec = importlib.util.spec_from_file_location(name, root/'tools/unit_calc.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.calculator


async def call(tool, args):
    try:
        return await tool.ainvoke(args)
    except ValueError as exc:
        return {'error': str(exc)}


async def main(path):
    shutil.copytree(CURRENT, path, ignore=shutil.ignore_patterns('__pycache__'))
    for flags in [('-i', str(HERE/'before.patch')), ('-R','-i',str(HERE/'pilot/before.patch'))]:
        subprocess.run(['patch','--batch','--fuzz=0','-s','-p1',*flags],cwd=path,check=True)
    def files(root):
        return {p.relative_to(root):p.read_bytes() for p in root.rglob('*.py')}
    old,current = files(path),files(CURRENT)
    assert set(old)==set(current)
    def restore(version):
        staging=path.parent/'prior_format'
        shutil.copytree(CURRENT, staging, ignore=shutil.ignore_patterns('__pycache__'))
        for flags in [('-i', str(HERE/'before.patch')), ('-R','-i',str(HERE/version))]:
            subprocess.run(['patch','--batch','--fuzz=0','-s','-p1',*flags],cwd=staging,check=True)
        return files(staging)
    midpoint=restore('pilot/format/before.patch')
    assert {str(p) for p in old if old[p]!=midpoint[p]} == {'tools/unit_calc.py','agents/calculation.py'}
    assert {str(p) for p in midpoint if midpoint[p]!=current[p]} == {'agents/output_format.py'}
    for group in ('long','files','sources','blind','probe','calc','research'):
        for row in map(json.loads,Path(group+'.jsonl').read_text().splitlines()):
            assert not re.search(r'格式.{0,20}[|｜]',row['prompt']), (group,row['case'])
    prior, final = calculator(path,'pilot_calc'), calculator(CURRENT,'final_calc')
    assert prior.args==final.args and prior.description==final.description
    audit={}
    for group in ('long','files','loop','sources','blind','probe'):
        records = []
        for row in map(json.loads, Path(group+'.jsonl').read_text().splitlines()):
            if row['arm']!='B':
                continue
            assert not ('四舍五入' in row['prompt'] and 'json' in row['prompt'].lower())
            for name,payload in row['arguments']:
                if name!='calculator':
                    continue
                args=json.loads(payload)
                result=await call(prior,args)
                assert result==await call(final,args), (group,row['case'],args)
                records.append(dict(case=row['case'],rep=row['rep'],turn=row['turn'],args=args,result=result))
        audit[group]=records
        print(group,len(records),'matched')
    fixed=[]
    for group in ('calc','research'):
        for row in map(json.loads, (HERE/'pilot'/(group+'.jsonl')).read_text().splitlines()):
            if row['arm']!='B':
                continue
            for name,payload in row['arguments']:
                if name!='calculator':
                    continue
                args=json.loads(payload)
                prev=await call(prior,args)
                if 'error' in prev:
                    fixed.append(dict(case=row['case'],rep=row['rep'],turn=row['turn'],args=args,
                                      old=prev,final=await call(final,args)))
    print('earlier failed expressions accepted',sum('error' not in r['final'] for r in fixed),'of',len(fixed))
    Path('replay.json').write_text(json.dumps(dict(unchanged=audit,pilot_errors=fixed),ensure_ascii=False,indent=2)+'\n')


if __name__=='__main__':
    with tempfile.TemporaryDirectory() as tmp:
        asyncio.run(main(Path(tmp)/'pilot'))
