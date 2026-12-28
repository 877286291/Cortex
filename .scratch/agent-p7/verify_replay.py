"""Replay historical arguments and batch boundaries; do not estimate new model usage."""
import json
import sys
from pathlib import Path
from langchain_core.messages import AIMessage,ToolMessage
here=Path(__file__).resolve().parent
sys.path.insert(0,str(here.parents[1]/'backend'))
from cortex.agents.tool_loop import stop_reason

row=max(map(json.loads,open(here.parent/'agent-p6/research.jsonl')),key=lambda r:r['total'])
assert row['case']=='vendor' and len(row['arguments'])==14
history=[]
offset=0
trace=[]
for q in row['requests']:
    if not q['tools']:
        break
    calls=[]
    answers=[]
    for name in q['tools']:
        tool,raw=row['arguments'][offset]
        assert name==tool
        status=row['results'][offset]
        args=json.loads(raw)
        calls.append(dict(id=str(offset),name=name,args=args))
        # Original logs contain status and final files, not full return bodies.
        content=row['state'].get(args.get('path'),'') if name=='read' else ''
        answers.append(ToolMessage(name=name,tool_call_id=str(offset),
                                   status='error' if status['error'] else 'success',
                                   content=status['error'] or json.dumps(dict(path=args.get('path'),content=content))))
        offset+=1
    history.extend([AIMessage(content='',tool_calls=calls),*answers])
    reason=stop_reason(history,row['prompt'])
    trace.append(dict(after=offset,tools=q['tools'],reason=reason))
    if reason:
        break
assert offset==5 and reason=='duplicate_write'
Path('replay.json').write_text(json.dumps(dict(original_calls=14,original_tokens=row['total'],trace=trace),indent=2))
print(trace)
