"""Keep isolated state for each paired session. Use the P1 measurement hooks unchanged."""
import argparse,asyncio,importlib,json,random,shutil,subprocess,sys,tempfile,uuid
from pathlib import Path
from datetime import datetime
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"agent-stress"))
from scenarios import QUESTIONS,FILES,NAMES,TARGET,history,before,grade

HERE=Path(__file__).resolve().parent
sys.path.insert(0,str(HERE.parent/'agent-p1'))
import benchmark as b

async def turn(m,k,i,rep,pos,tid,uid,root,history_msgs,prompt):
    history_msgs.append(dict(role='user',content=prompt,id=uuid.uuid4().hex))
    r=b.current=dict(case=k,name=NAMES.get(k,k),arm=m.side,rep=rep,position=pos,turn=i,prompt=prompt,
        history=len(history_msgs)-1,requests=[],sse_tools=[],target=TARGET.get((k,i),[]),
        timestamp=datetime.now().astimezone().isoformat(timespec='seconds'))
    payload={'messages':history_msgs,'model':m.cfg.DEFAULT_MODEL,'enableThinking':True,
             'thinkingEffort':'auto','autoApprove':False}
    answers={}; tools={}; events=[]; visible_at={}; r['arguments']=[]
    async def drive():
        async for raw in m.run(tid,uuid.uuid4().hex,payload):
            if not raw.startswith('data: '):continue
            ev=json.loads(raw[6:]); typ=ev['type']
            if typ=='TEXT_MESSAGE_CONTENT' and ev['delta']:
                r.setdefault('first_text_s',round(b.clock()-b.start,4))
                if ev['delta'].strip():
                    now=round(b.clock()-b.start,4)
                    r.setdefault('first_visible_s',now)
                    visible_at.setdefault(ev['messageId'],now)
                answers.setdefault(ev['messageId'],[]).append(ev['delta'])
            elif typ=='TOOL_CALL_START':
                name=tools[ev['toolCallId']]=ev['toolCallName']
                r['sse_tools'].append(name)
            elif typ=='TOOL_CALL_ARGS':
                r['arguments'].append([tools.get(ev['toolCallId']),ev['delta']])
            elif typ=='TOOL_CALL_RESULT':
                events.append((tools.get(ev['toolCallId']),ev['content']))
            elif typ in ('TOOL_APPROVAL_REQUEST','TOOL_QUESTION_REQUEST'):
                m.approval.resolve(uid,tid,ev['toolCallId'],False if typ=='TOOL_APPROVAL_REQUEST' else {'selected':[]})
            elif typ=='RUN_ERROR':r['error']=ev['message'][:240]
            elif typ=='RUN_FINISHED':
                r['finished']=True
                for key in ('toolLoopStopped','calculationChecks','calculationMismatches','calculationCorrections','readOnlyTurn','budgetChanges','completeHits','projectContext','reusedOutput','roundingRetry','formatNormalized','formatRetry','crossTurnHits','contextPages','toolStopReason'):
                    r[key]=ev.get('metadata',{}).get(key,0)
                r['reused']=ev.get('metadata',{}).get('reusedToolCalls',0)
                r['retry']=ev.get('metadata',{}).get('operationRetry',False)
    b.start=b.clock()
    try:await asyncio.wait_for(drive(),120)
    except Exception as e:r['error']=type(e).__name__+': '+str(e)[:200]
    r['seconds']=round(b.clock()-b.start,4)
    r['answer']=''.join(list(answers.values())[-1]) if answers else ''
    r['final_start_s']=visible_at.get(next(reversed(answers))) if answers else None
    r['preambles']=[''.join(x) for x in list(answers.values())[:-1] if ''.join(x).strip()]
    history_msgs.append(dict(role='assistant',content=r['answer'],id=uuid.uuid4().hex))
    r['success']=bool(r.get('finished') and not r.get('error') and grade(k,i,r['answer'],root,events))
    r['evidence']=[(n,s[:2400]) for n,s in events if n in ('read','project_search','fetchWeb','calculator')] if k in list(NAMES)[12:] else []
    r['results']=[dict(name=n,chars=len(s),error=s[:120] if ('工具执行失败' in s or '工具参数无效' in s or '"ok": false' in s or 'is not a valid tool' in s) else None) for n,s in events]
    r['state']={str(p.relative_to(root)):p.read_text()[:1500] for p in root.rglob('*') if p.is_file() and p.suffix in {'.md','.csv','.ini','.txt'} and not p.name.startswith('.')}
    r['calls']=[n for q in r['requests'] for n in q['tools']]
    primary=[q for q in r['requests'] if q['stream'] and q['visible']]
    r['initial']=primary[0]['visible'] if primary else []
    r['gap']=bool(r['target'] and not set(r['target']).intersection(r['initial']))
    r['load']='load_tools' in r['sse_tools']
    r['expanded']=any('load_tools' in q['tools'] and j+1<len(primary) and len(primary[j+1]['visible'])>len(q['visible']) for j,q in enumerate(primary))
    r['followed']=any(set(q['tools']) & set(q['visible']) & set(r['target']) and any('load_tools' in prev['tools'] for prev in primary[:j]) for j,q in enumerate(primary))
    r['direct']=[t for q in primary for t in q['tools'] if t not in q['visible']]
    for metric in ('input','output','total'):
        r[metric]=sum(q[metric] for q in r['requests']) if r['requests'] and all(q.get(metric)!=None for q in r['requests']) else None
    return r

async def session(m,k,rep,pos,folder,out):
    uid='test'+uuid.uuid4().hex[:10]; tid=uuid.uuid4().hex
    cfg=m.cfg
    for attr in ('WORKSPACE_BASE','MY_SKILLS_DIR','INSTALLED_SKILLS_DIR','SHARED_SKILLS_DIR',
                 'AUTH_DB','ARTIFACT_DB','PROJECT_DB','TASK_DB'):
        setattr(cfg,attr,folder/attr)
    cfg.COMPACT_AT=6000 if k=='recall' else m.threshold
    cfg.WEB_SEARCH_OFFLINE=k not in ('links','peps','crossweb','registry')
    m.ident.set_identity(uid,'测试',True)
    if k in ('policy','council'):m.ident.set_project(m.projects.save(uid,'松岚','只根据所给制度原文回答，列出完整的可点击引用。'))
    owner=m.ident.workspace_id()
    root=cfg.WORKSPACE_BASE/owner;root.mkdir(parents=True)
    for name,body in FILES.get(k,{}).items():
        (root/name).write_text(body)
        if k in ('policy','council'):m.knowledge.index(owner,name)
    if k=='archive':
        m.stores.record_conversation(owner,'past','紫藤验收单的签收情况？','紫藤验收单号 AT-4793，签收人罗芊。')
    h=history(k)
    # The client sends the full dialogue. Prior turns are also searchable by the agent.
    for j in range(0,len(h),2):
        m.stores.record_conversation(owner,tid,h[j]['content'],h[j+1]['content'])
    for i,prompt in enumerate(QUESTIONS[k],1):
        before(k,i,root)
        r=await turn(m,k,i,rep,pos,tid,uid,root,h,prompt)
        print(json.dumps(r,ensure_ascii=False),file=out,flush=True)
        print(rep,k,i,m.side,r['total'],r['seconds'],r['calls'],r['success'],r.get('error',''),flush=True)
        if not rep and (not r['total'] or not r['success']):raise RuntimeError('warmup failed')
    if owner in m.ws._ensure_cache:
        await m.ws.close_session(owner)
        m.ws._ensure_cache.pop(owner,None)
        subprocess.run(['docker','rm','-f',m.ws.container_name(owner)],check=True,stdout=subprocess.DEVNULL)

async def main(base):
    sys.path.insert(0,str(base))
    for side in 'AB':
        shutil.copytree(b.ROOT/'backend/cortex',base/side,ignore=shutil.ignore_patterns('__pycache__'))
        sys.path.insert(0, str(HERE.parent/'agent-ab'))
        from snapshots import restore_p10
        restore_p10(base/side)
    subprocess.run(['patch','-s','--batch','--fuzz=0','-p1','-i',str(HERE/'before.patch')],cwd=base/'A',check=True)
    mods={s:b.setup(base,s) for s in 'AB'}
    for s,m in mods.items():
        m.stores=importlib.import_module(s+'.stores')
        m.threshold=m.cfg.COMPACT_AT
    b.AsyncCompletions.create=b.create
    b.AsyncStream.__aiter__=b.iterate
    keys=list(NAMES)[args.group*4:args.group*4+4]
    order={k:i%2 for i,k in enumerate(keys)}
    with args.output.open('x') as out:
        for rep in range(6):
            random.Random(810+rep).shuffle(keys)
            for k in keys if rep else ['warm']:
                if (rep,k) in getattr(args,'skip',set()):
                    continue
                pair='AB' if (rep+order.get(k,0))%2==0 else 'BA'
                for pos,side in enumerate(pair,1):
                    await session(mods[side],k,rep,pos,base/f'{rep}_{k}_{side}',out)
if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('group',type=int,choices=range(6));p.add_argument('output',type=Path)
    p.add_argument('--skip-complete',type=Path,help='Previously completed paired sessions only')
    args=p.parse_args()
    if args.skip_complete:
        previous=list(map(json.loads,args.skip_complete.read_text().splitlines()))
        args.skip={(r['rep'],r['case']) for r in previous}
        assert all({r['arm'] for r in previous if (r['rep'],r['case'])==key}=={'A','B'} for key in args.skip)

    if args.group>=3:
        from extra import QUESTIONS,FILES,NAMES,before,grade
    with tempfile.TemporaryDirectory(prefix='cortex-stress-') as tmp:
        asyncio.run(main(Path(tmp)))
