"""Paired real-model report requests with the same historical erroneous recommendation."""
import asyncio
import importlib
import json
import shutil
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path
from run import HERE, FILES, QUESTIONS, b, turn

old = next(r for r in map(json.loads,(HERE.parent/'agent-p10/research.jsonl').read_text().splitlines())
           if (r['case'],r['rep'],r['turn'],r['arm'])==('vendor',1,1,'B'))
assert '3,480' in old['answer'] and old['prompt']==QUESTIONS['vendor'][0]


async def replay(base, side, mod, rep, pos):
    uid, tid = 'test'+uuid.uuid4().hex[:10], uuid.uuid4().hex
    folder=base/f'{rep}_{side}'
    for attr in ('WORKSPACE_BASE','MY_SKILLS_DIR','INSTALLED_SKILLS_DIR','SHARED_SKILLS_DIR',
                 'AUTH_DB','ARTIFACT_DB','PROJECT_DB','TASK_DB'):
        setattr(mod.cfg,attr,folder/attr)
    mod.ident.set_identity(uid,'测试',True)
    root=mod.cfg.WORKSPACE_BASE/uid
    root.mkdir(parents=True)
    cache=importlib.import_module(side+'.tools.reuse').ReadCache(tid)
    reader=importlib.import_module(side+'.tools.file_tools').read
    with cache.activate():
        for path,body in FILES['vendor'].items():
            (root/path).write_text(body)
            await reader.coroutine(path=path)
    store=importlib.import_module(side+'.stores')
    store.record_conversation(uid,tid,old['prompt'],old['answer'],used_tools={'read'})
    h=[dict(role=role,content=old[key],id=uuid.uuid4().hex)
       for role,key in [('user','prompt'),('assistant','answer')]]
    r=await turn(mod,'vendor',2,rep,pos,tid,uid,root,h,QUESTIONS['vendor'][1])
    r['injected']=old['answer']
    return r


async def main(base,output):
    sys.path.insert(0,str(base))
    for side in 'AB':
        shutil.copytree(b.ROOT/'backend/cortex',base/side,ignore=shutil.ignore_patterns('__pycache__'))
    subprocess.run(['patch','-s','--batch','--fuzz=0','-p1','-i',str(HERE/'before.patch')],cwd=base/'A',check=True)
    mods={s:b.setup(base,s) for s in 'AB'}
    b.AsyncCompletions.create=b.create
    b.AsyncStream.__aiter__=b.iterate
    with output.open('x') as f:
        for rep in range(1,6):
            for pos,s in enumerate('AB' if rep%2 else 'BA',1):
                row=await replay(base,s,mods[s],rep,pos)
                print(json.dumps(row,ensure_ascii=False),file=f,flush=True)
                print(rep,s,row['success'],row['calls'],row['total'],row.get('error'),flush=True)

if __name__=='__main__':
    with tempfile.TemporaryDirectory() as tmp:
        asyncio.run(main(Path(tmp),Path(sys.argv[1])))
