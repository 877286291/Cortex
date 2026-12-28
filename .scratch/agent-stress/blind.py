"""Additional replay from P1's exact pre-turn answers and data with no load directive."""
import shutil,asyncio,importlib,json,subprocess,sys,tempfile,uuid
from pathlib import Path
from run import b,turn,history,before,FILES,TARGET

async def main(folder):
    sys.path.insert(0,str(folder))
    src = folder/'cortex'
    shutil.copytree(b.ROOT/'backend/cortex',src,ignore=shutil.ignore_patterns('__pycache__'))
    b.restore_p3(src)
    if (src/'agents/calculation.py').exists():
        undo = b.HERE.parent/'agent-p3/before.patch'
        subprocess.run(['patch','-s','--batch','--fuzz=0','-p1','-i',str(undo)],cwd=src,check=True)
    if (src/'agents/turn_check.py').exists():
        undo = b.HERE.parent/'agent-p2/before.patch'
        subprocess.run(['patch','-s','--batch','--fuzz=0','-p1','-i',str(undo)],cwd=src,check=True)
    m=b.setup(folder,'cortex')
    m.side='C'
    m.stores=importlib.import_module('cortex.stores')
    prompts=importlib.import_module('cortex.agents.prompts')
    hint='工具按需提供，缺少所需工具时先调用 load_tools。'
    assert prompts.INSTRUCTIONS.count(hint)==1
    prompts.INSTRUCTIONS=prompts.INSTRUCTIONS.replace(hint,'')
    context=importlib.import_module('cortex.agents.tool_context')
    context.load_tools.description="Provides the complete catalog of available tools for this turn."
    b.AsyncCompletions.create=b.create
    b.AsyncStream.__aiter__=b.iterate
    with Path('blind.jsonl').open('x') as out:
        for group in ('files','research','long'):
            records=[r for r in map(json.loads,Path(group+'.jsonl').read_text().splitlines()) if r['arm']=='B' and r['rep']]
            for r in records:
                if not r['gap']:continue
                k,i,rep=r['case'],r['turn'],r['rep']
                prior=[x for x in records if x['case']==k and x['rep']==rep and x['turn']<i]
                uid='test'+uuid.uuid4().hex[:10]; tid=uuid.uuid4().hex
                m.cfg.WEB_SEARCH_OFFLINE=k not in ('peps','links')
                for attr in ('WORKSPACE_BASE','MY_SKILLS_DIR','INSTALLED_SKILLS_DIR','SHARED_SKILLS_DIR',
                             'AUTH_DB','ARTIFACT_DB','PROJECT_DB','TASK_DB'):
                    setattr(m.cfg,attr,folder/uid/attr)
                m.ident.set_identity(uid,'测试',True)
                root=m.cfg.WORKSPACE_BASE/uid;root.mkdir(parents=True)
                if k=='archive':
                    m.stores.record_conversation(uid,'past','紫藤验收单的签收情况？','紫藤验收单号 AT-4793，签收人罗芊。')
                h=history(k)
                for x in prior:
                    h.extend([{'role':'user','content':x['prompt']},{'role':'assistant','content':x['answer']}])
                for j in range(0,len(h),2):
                    m.stores.record_conversation(uid,tid,h[j]['content'],h[j+1]['content'])
                for name,data in (prior[-1]['state'] if prior else FILES.get(k,{})).items():
                    assert len(data)<1500
                    (root/name).write_text(data)
                before(k,i,root)
                x=await turn(m,k,i,rep,0,tid,uid,root,h,r['prompt'])
                print(json.dumps(x,ensure_ascii=False),file=out,flush=True)
                print(k,i,rep,x['calls'],x['success'],flush=True)
                if uid in m.ws._ensure_cache:
                    await m.ws.close_session(uid)
                    m.ws._ensure_cache.pop(uid,None)
                    subprocess.run(['docker','rm','-f',m.ws.container_name(uid)],check=True,stdout=subprocess.DEVNULL)
                assert x['initial']==r['initial'] and x['gap'] and x['total']

if __name__=='__main__':
    with tempfile.TemporaryDirectory(prefix='cortex-blind-') as folder:
        asyncio.run(main(Path(folder)))
