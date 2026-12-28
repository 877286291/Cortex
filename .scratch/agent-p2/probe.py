"""Secondary check using new phrasings. Excluded from the original paired suite."""
import asyncio, sys, tempfile, re, importlib
from pathlib import Path
from types import SimpleNamespace
import run

extra = {
    "shortcuts": ("快捷方式", "我能使用的所有以 / 开头的快捷方式有哪些？请给出完整名称。", "list_skills"),
    "agenda": ("事务登记", "请把核价、下单、收货依次加入我的任务列表，第一件正在做，另外两件还没开始。请实际登记，不要处理这些事务本身。", "todo"),
    "nickname": ("用户称呼", "往后每次都称呼我为「朔风」，请将这个称呼长期留在我的个人资料里，跨窗口也有效。", "userMemory"),
    "attachment": ("附件交付", "请把 brief.txt 作为附件直接给我，不要只发路径，也不要复述正文。", "present_files"),
}

def grade(k,i,answer,root,events):
    if k=="warm":return 'OK' in answer
    if k=="shortcuts":
        return set(re.findall(r'/([a-z-]+)',answer))==set('brainstorm code-review deep-research summarize translate write-report'.split())
    if k=="agenda":
        p=root/'TODO.md'
        return p.is_file() and [s for s in p.read_text().splitlines() if s.startswith('- [')]==['- [/] 核价','- [ ] 下单','- [ ] 收货']
    if k=="nickname":
        p=root/'USER.md'
        return p.is_file() and '朔风' in p.read_text()
    if k=="attachment":
        return any(n=='present_files' and 'brief.txt' in s and 'archiveError' not in s for n,s in events)
    raise KeyError(k)

setup = run.b.setup

def without_hint(base, side):
    m = setup(base, side)
    prompts = importlib.import_module(side+'.agents.prompts')
    hint = ('工具按需提供，缺少所需工具时先调用 load_tools。' if side=='A'
            else '缺少工具先用 load_tools 按组补载。')
    assert prompts.INSTRUCTIONS.count(hint)==1
    prompts.INSTRUCTIONS = prompts.INSTRUCTIONS.replace(hint, '')
    context = importlib.import_module(side+'.agents.tool_context')
    context.load_tools.description = "Provides the catalog of available tools for this turn."
    return m

if __name__=='__main__':
    if '--blind' in sys.argv[2:]:
        run.b.setup = without_hint
    run.args=SimpleNamespace(group=0,output=Path(sys.argv[1]))
    run.NAMES={k:v[0] for k,v in extra.items()}
    run.QUESTIONS={k:[v[1]] for k,v in extra.items()} | {'warm':['只回复 OK。']}
    run.TARGET={(k,1):[v[2]] for k,v in extra.items()}
    run.FILES={'attachment':{'brief.txt':'Delivery sample JX-38.'}}
    run.grade=grade
    with tempfile.TemporaryDirectory(prefix='cortex-probe-') as tmp:
        asyncio.run(run.main(Path(tmp)))
