"""Replay recorded failing calculator expressions, without model requests."""
import asyncio
import json
from pathlib import Path
import sys
from decimal import Decimal

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here.parents[1]/'backend'))
from cortex.tools import calculator

async def main():
    audit = []
    for r in map(json.loads,(here.parent/'agent-p5/calc.jsonl').read_text().splitlines()):
        if r['arm']!='B':
            continue
        for (name, raw), status in zip(r['arguments'],r['results']):
            if name != 'calculator' or not status['error']:
                continue
            result = await calculator.ainvoke(json.loads(raw))
            outputs = result['results']
            if r['case']=='tariff':
                assert Decimal('2697.49') in map(Decimal, outputs.values())
            elif r['case']=='allocation':
                if 'finalSum' in outputs:
                    assert Decimal(outputs['finalSum'])==13753
                else:
                    assert [int(outputs['floor'+k]) for k in 'ABCD']==[2338,3163,4263,3988]
                    assert int(outputs['remain'])==1
            audit.append({'case':r['case'],'rep':r['rep'],'previous_error':status['error'],**result})
    assert len(audit)==7
    Path('replay.json').write_text(json.dumps(audit,indent=2,ensure_ascii=False)+'\n')
    print(len(audit),'expressions verified')

if __name__=='__main__':
    asyncio.run(main())
