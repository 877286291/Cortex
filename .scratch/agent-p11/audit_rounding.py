"""Replay the recorded arithmetic locally. Never included in live pass rates."""
import asyncio
import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / 'backend'))
from cortex.agents.calculation import RoundedFields
from cortex.tools import calculator


async def audit(path, arm, version):
    records = []
    for row in map(json.loads, path.read_text().splitlines()):
        if row['case'] != 'tariff' or row['arm'] != arm:
            continue
        check = RoundedFields.parse(row['prompt'])
        tool, = check.bind([calculator])
        values = []
        for name, args in row['arguments']:
            if name == 'calculator':
                expression = json.loads(args)['expression']
                try:
                    values.append(await tool.ainvoke({'expression': expression}))
                except ValueError as exc:
                    values.append({'expression': expression, 'error': str(exc)})
        records.append(dict(version=version, repeat=row['rep'], results=values,
                            answer=row['answer'], passed_live=row['success'],
                            supported=check.supports(row['answer'])))
    return records


async def main():
    previous = await audit(HERE.parent/'agent-stability/calc.jsonl', 'B', '历史 P3')
    assert len(previous) == 5
    assert any(not r['passed_live'] and not r['supported'] for r in previous)
    cohorts = [previous]
    if Path('calc.jsonl').exists():
        for arm, version in [('A', '本轮 P10'), ('B', '本轮 P11')]:
            rows = await audit(Path('calc.jsonl'), arm, version)
            assert len(rows) == 5
            cohorts.append(rows)
    for batch in cohorts:
        print(batch[0]['version'], [(r['repeat'], r['passed_live'], r['supported']) for r in batch])
    Path('rounding-audit.json').write_text(json.dumps(
        sum(cohorts, []), indent=2, ensure_ascii=False) + '\n')


if __name__ == '__main__':
    asyncio.run(main())
