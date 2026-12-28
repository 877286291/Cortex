"""Run paired local agent tests against Cortex's configured real model."""
import argparse
import asyncio
import importlib
import json
import random
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

from dotenv import load_dotenv
from openai import AsyncStream
from openai.resources.chat.completions import AsyncCompletions
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'agent-ab'))
from snapshots import restore_p3, restore_p4, restore_p5, restore_p6
from cases import CASES, prepare, grade

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
load_dotenv(ROOT/'.env')
load_dotenv(ROOT/'backend/.env')
clock = time.perf_counter
original_create = AsyncCompletions.create
original_iter = AsyncStream.__aiter__
current = None

def usage(row, result):
    u = result.usage
    if u:
        row.update(input=u.prompt_tokens, output=u.completion_tokens, total=u.total_tokens,
                   reasoning=getattr(u,'reasoning_tokens',None))

async def create(self, *args, **kwargs):
    # Fix temperature in both arms. Capture delegated completions too.
    kwargs['temperature'] = 0
    row = dict(stream=kwargs.get('stream',False),tools=[],model=kwargs['model'])
    enabled = (kwargs.get('extra_body') or {}).get('chat_template_kwargs',{}).get('enable_thinking')
    row['effort'] = 'off' if enabled is False else kwargs.get('reasoning_effort') or 'default'
    schemas = kwargs.get('tools') or []
    row['visible'] = [s['function']['name'] for s in schemas]
    row['schema_chars'] = len(json.dumps(schemas,ensure_ascii=False,separators=(',',':')))
    row['result_chars'] = sum(len(m.get('content') or '') for m in kwargs['messages'] if m['role']=='tool')
    current['requests'].append(row)
    result = await original_create(self,*args,**kwargs)
    if row['stream']:
        result._ab_row = row
    else:
        # Non-streamed delegates use the SDK's with_raw_response wrapper.
        parsed = result.parse() if hasattr(result, "parse") else result
        usage(row,parsed)
        for choice in parsed.choices:
            row['tools'].extend(tc.function.name for tc in choice.message.tool_calls or [])
    return result

async def iterate(self):
    row = self._ab_row
    async for chunk in original_iter(self):
        usage(row,chunk)
        for choice in chunk.choices:
            delta=choice.delta
            if delta.content or delta.tool_calls or getattr(delta,'reasoning_content',None):
                current.setdefault('first_model_s',round(clock()-start,4))
            for tc in delta.tool_calls or []:
                if tc.function and tc.function.name:
                    row['tools'].append(tc.function.name)
        yield chunk

def setup(base, side):
    def mod(name):
        return importlib.import_module(side+'.'+name)
    c = mod('config')
    c.WEB_SEARCH_OFFLINE=True
    c.EMBED_URL=''
    c.APPROVAL_TOOLS={'exec'}
    c.QUESTION_TOOLS={'askUserQuestion'}
    agent=mod('agents.coordinator')
    agent.fire_auto_remember=lambda *_: None
    return SimpleNamespace(side=side, cfg=c, run=agent.run, ident=mod('identity'), approval=mod('approval'),
                           projects=mod('projects'), knowledge=mod('knowledge'), ws=mod('workspace_sandbox'))

async def trial(m, key, rep, position, folder, uid):
    global current, start
    cfg=m.cfg
    for attr in ('WORKSPACE_BASE','MY_SKILLS_DIR','INSTALLED_SKILLS_DIR','SHARED_SKILLS_DIR',
                 'AUTH_DB','ARTIFACT_DB','PROJECT_DB','TASK_DB'):
        setattr(cfg,attr,folder/attr)
    m.ident.set_identity(uid,'测试',True)
    if key=='project':
        m.ident.set_project(m.projects.save(uid,'金桂','按原文引用资料。'))
    owner=m.ident.workspace_id()
    root=cfg.WORKSPACE_BASE/owner
    root.mkdir(parents=True)
    messages=prepare(key,root)
    if key=='project':
        m.knowledge.index(owner,'policy.md')
    payload={'messages':messages,'model':cfg.DEFAULT_MODEL,'enableThinking':True,
             'thinkingEffort':'auto','autoApprove':False}
    r=current=dict(case=key,arm=m.side,rep=rep,position=position,requests=[],sse_tools=[],
                   timestamp=datetime.now().astimezone().isoformat(timespec='seconds'))
    outputs=[]
    answers={}
    tid=uuid.uuid4().hex
    async def drive():
        async for raw in m.run(tid,uuid.uuid4().hex,payload):
            if not raw.startswith('data: '): continue
            ev=json.loads(raw[6:])
            t=ev['type']
            elapsed=round(clock()-start,4)
            if t=='TEXT_MESSAGE_CONTENT' and ev['delta']:
                r.setdefault('first_text_s',elapsed)
                answers.setdefault(ev['messageId'],[]).append(ev['delta'])
            if t=='TOOL_CALL_START':
                r['sse_tools'].append(ev['toolCallName'])
            if t=='TOOL_CALL_RESULT':
                outputs.append(ev['content'])
            if t in ('TOOL_APPROVAL_REQUEST','TOOL_QUESTION_REQUEST'):
                m.approval.resolve(uid,tid,ev['toolCallId'],False if t=='TOOL_APPROVAL_REQUEST' else {'selected':[]})
            if t=='RUN_ERROR':
                r['error']=ev['message'][:300]
            if t=='RUN_FINISHED':
                r['finished']=True
                r['reused']=ev.get('metadata',{}).get('reusedToolCalls',0)
    start=clock()
    try:
        await asyncio.wait_for(drive(),90)
    except Exception as e:
        r['error']=type(e).__name__+': '+str(e)[:180]
    r['seconds']=round(clock()-start,4)
    r['answer']=''.join(list(answers.values())[-1]) if answers else ''
    try:
        r['success']=bool(r.get('finished') and grade(key,r['answer'],root,outputs))
    except (ValueError,OSError):
        r['success']=False
    r['calls']=[n for q in r['requests'] for n in q['tools']]
    r['result_count']=len(outputs)
    for metric in ('input','output','total'):
        r[metric]=sum(q[metric] for q in r['requests']) if r['requests'] and all(q.get(metric)!=None for q in r['requests']) else None
    if owner in m.ws._ensure_cache:
        await m.ws.close_session(owner)
        m.ws._ensure_cache.pop(owner,None)
        subprocess.run(['docker','rm','-f',m.ws.container_name(owner)],check=True,stdout=subprocess.DEVNULL)
    return r

async def run(args,base):
    sys.path.insert(0,str(base))
    for side in 'AB':
        shutil.copytree(ROOT/'backend/cortex',base/side,ignore=shutil.ignore_patterns('__pycache__'))
        restore_p3(base/side)
    if (base/'B/agents/calculation.py').exists():
        undo_p3 = HERE.parent/'agent-p3/before.patch'
        for side in 'AB':
            subprocess.run(['patch','-s','--batch','--fuzz=0','-p1','-i',str(undo_p3)],cwd=base/side,check=True)
    if (base/'B/agents/turn_check.py').exists():
        undo_p2 = HERE.parent/'agent-p2/before.patch'
        for side in 'AB':
            subprocess.run(['patch','-s','--batch','--fuzz=0','-p1','-i',str(undo_p2)],cwd=base/side,check=True)
    subprocess.run(['patch','-s','--batch','--fuzz=0','-p1','-i',str(HERE/'before.patch')],cwd=base/'A',check=True)
    mods={s:setup(base,s) for s in 'AB'}
    AsyncCompletions.create=create
    AsyncStream.__aiter__=iterate
    uid='test'+uuid.uuid4().hex[:9]
    keys=list(CASES)
    orders={k:i%2 for i,k in enumerate(keys)}
    if args.only:
        assert args.only in keys
        keys = [args.only]
    with args.output.open('x') as output:
        for rep in range(args.rounds+1):
            random.Random(861+rep).shuffle(keys)
            for key in keys if rep else ['warm']:
                order='AB' if (orders.get(key,0)+rep)%2==0 else 'BA'
                for pos,side in enumerate(order,1):
                    folder=base/f'{rep}-{key}-{side}'
                    r=await trial(mods[side],key,rep,pos,folder,uid)
                    print(json.dumps(r,ensure_ascii=False),file=output,flush=True)
                    print(rep,key,side,r['seconds'],r['total'],r['calls'],r['success'],r.get('error',''),flush=True)
                    if not rep and (not r['total'] or not r.get('finished')):
                        raise RuntimeError('Missing model response or usage during warmup')
if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('output',type=Path)
    parser.add_argument('--rounds',type=int,default=2)
    parser.add_argument("--workflows",action="store_true")
    parser.add_argument('--only')
    args=parser.parse_args()
    if args.workflows:
        from workflows import CASES, prepare, grade
    with tempfile.TemporaryDirectory(prefix='cortex-paired-') as tmp:
        asyncio.run(run(args,Path(tmp)))
