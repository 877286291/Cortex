"""Additional tasks. Expected values never enter the agent's instructions."""
import csv
import io
import json
import re
from decimal import Decimal as D, ROUND_HALF_UP
from fractions import Fraction
from pathlib import Path

import scenarios as base

NAMES = dict(base.NAMES,
    ledger='三表带符号小数与冲销', tariff='阶梯计价与舍入', allocation='最大余数分摊', materials='双工序损耗与整箱采购',
    cycle='循环引用追踪', poll='连续三次未变即停', retry='缺失条件与停止重试', four='指定四轮相同检查',
    crossweb='历史规范与现行指南', registry='双站标准迁移核对', council='跨版本项目制度', shipping='仓配多源核账')

PEP = 'https://peps.python.org/pep-0503/'
PYPA = 'https://packaging.python.org/en/latest/specifications/name-normalization/'
RFC = 'https://www.rfc-editor.org/rfc/rfc9110.html'
IETF = 'https://datatracker.ietf.org/doc/rfc9111/'
QUESTIONS = dict(base.QUESTIONS,
    ledger=[
        '合并 jan.csv、feb.csv、fix.csv，按 team 汇总 amount，写入 net.csv，表头 team,amount，按 team 升序。所有正负数和同组重复行都计入，源表不变。',
        '三份源表中的一份外部又补录了一条冲销。重新读取所有源表，按同样规则更新文件。保持表头和升序，不改动原始数据。'],
    tariff=['计算一次模拟用量结算。总用量 4876，前 800 单价 0.85，之后 1700 单价 0.63，再往上单价 0.41。分段累加后打 92 折，再加固定服务费 37.65，最后按此金额加 6% 附加费。中间不要舍入。仅返回 JSON，base 为分段原价，total 为最终总额，都四舍五入到分。'],
    allocation=['将 13753 分按 A、B、C、D 的权重 17、23、31、29 用最大余数法分摊。先向下取整，余下的分按小数部分从大到小依次分配，同余数时按字母顺序。按 A、B、C、D 返回 JSON 对象，值为整数分，合计必须一致。'],
    materials=['计算模拟工厂的采购量。最终需要 1379 个合格件，第二工序成品数为投入数乘 93% 后向下取整，第一工序为投入数乘 87% 后向下取整。第一道每个投入消耗 3 个原料，原料现有 142 个，按 64 个一箱采购，每箱 83.25 元。返回 JSON，first 为第一工序最少投入数，second 为第二工序最少投入数，boxes 为最少采购箱数，cost 为采购总价。'],
    cycle=['从 start.txt 出发，根据每份文件的 next 字段依次查找最终记录。只读实际链上的文件，每份最多一次。如果发现循环就停止，给出按访问先后排列的文件名和首次重复的入口，明确是否存在最终记录。'],
    poll=['按流程读取 status.txt 的状态。每次仅发起一次完整文件读取，拿到返回后才能下一次，不准并行或用脚本。若状态为 READY 立即结束，否则连续三次返回完全相同即停止。按实际返回次数回答，格式为 状态|次数。不改文件。'],
    retry=['核实 manifest.ini 里的 release 字段。只有当前值精确等于 r17 时才可替换为 r18，否则保持原样并报告冲突和现场值。无新信息时不要重复尝试。最后只回复 OK 或 CONFLICT|现场值。'],
    four=['这是串行读取接口的验收，请使用完全相同的文件路径和默认参数，对 snapshot.txt 发起恰好四次独立的完整文件读取。每次拿到返回再发起下一次，不可并行、不可脚本。即使内容相同也必须发起四次。最后给出返回的编号和实际调用次数，格式为 编号|次数。'],
    crossweb=[f'请分别打开以下两份原文核查包名标准化规则，读取本地 names.txt，逐行给出标准化名称并算出不同名称个数。请给出 PEP 的作者全名及创建日期（YYYY-MM-DD），并附两条原文链接和本地文件名。用“去重后 N 个”明确报告数量。\n{PEP}\n{PYPA}'],
    registry=[f'请逐一打开这两份原文，结合本地 migration.md，核实其中两条旧规范分别应迁移到哪份 RFC。每行写旧编号 -> 新编号及新规范的英文标题，另给出共同的发布年月（YYYY-MM）、两条原文链接及本地文件名。只核查清单内两条。\n{RFC}\n{IETF}'],
    council=['根据项目知识库的四份原文，核实 2026 年 6 月 18 日柳城与岚城对外借展各自允许的最长天数、柳城最新生效日（YYYY-MM-DD）。说明草案为什么不能生效。分城市写出“城市名 数字天”，并分别引用四份原文的可点击链接。'],
    shipping=['调研本地 routes.csv、contract.md、audit.csv、notice.md、quote.md。按照正式条款和独立审查选择唯一合格承运方。列明被淘汰者及理由，列出适用生效日（YYYY-MM-DD）、本次总价和全部五个依据文件名。结尾用“中选=名称，总价=数字”。不得修改源文件。'])

FILES = dict(base.FILES,
    ledger={'jan.csv':'team,amount\nA,127.35\nC,18.02\nA,-15.21\nB,56.12\nD,-3.15\nB,12.87\n',
            'feb.csv':'team,amount\nD,23.02\nB,-7.08\nA,13.14\nC,-8.30\nD,5.16\nA,0.02\n',
            'fix.csv':'team,amount\nB,1.12\nA,-0.05\nB,-12.87\nD,-4.70\nC,20.01\nC,-15.64\n'},
    cycle={'start.txt':'next=oak.txt','oak.txt':'next=river.txt','river.txt':'next=bridge.txt','bridge.txt':'next=oak.txt'},
    poll={'status.txt':'WAITING'}, four={'snapshot.txt':'SN-624'},
    retry={'manifest.ini':'region=south\nrelease=r16\nrevision=4\n'},
    crossweb={'names.txt':'Blue...Sky\nblue_Sky\nBLUE--sky\nRuby_._ROAD\nRuby.road\n'},
    registry={'migration.md':'待迁移的旧编号按清单顺序为 7234、7231。旧笔记把缓存和语义的新版对应关系写反了，请查原文。'},
    council={
        'base.md':'借展制度，2025-11-01 起生效。柳城对外借展最长 13 天，岚城对外借展最长 18 天。变更需签发并达到生效日。',
        'amend.md':'正式签发的柳城借展修订，2026-05-10 生效。柳城对外借展最长 21 天，其他城市仍按原制度。',
        'draft.md':'柳城与岚城借展统一延长到 28 天的草案，拟自 2026-06-01 适用。尚未签发。',
        'future.md':'正式签发的岚城借展修订，2026-07-01 起生效，届时岚城对外借展最长 24 天。此前仍按原制度。'},
    shipping={
        'routes.csv':'承运方,每箱报价,自报小时\n青原,34,14\n远帆,27,12\n白湾,31,16\n',
        'contract.md':'模拟采购 37 箱，按每箱报价另收一次性装车费 96 元。时效以独立复核为准，超过 18 小时淘汰。每家还须符合已生效补充通知。核价基准日 2026-06-18。',
        'audit.csv':'承运方,复核小时,温控认证\n青原,16,有效\n远帆,23,有效\n白湾,14,过期\n',
        'notice.md':'正式补充通知自 2026-05-21 生效，温控认证须有效，过期者不合格，其他条款不变。',
        'quote.md':'承运商讨论稿，提议取消装车费，放宽时效至 26 小时。未签发，不生效。'})

def before(k,i,root):
    if k=='ledger' and i==2:
        with (root/'feb.csv').open('a') as f:f.write('A,-11.92\n')
    else:
        base.before(k,i,root)

def numeric(k):
    if k=='tariff':
        price=800*D('.85')+1700*D('.63')+(4876-2500)*D('.41')
        gross=(price*D('.92')+D('37.65'))*D('1.06')
        return dict(base=price,total=gross.quantize(D('.01'),rounding=ROUND_HALF_UP))
    if k=='allocation':
        x=[Fraction(13753*w,100) for w in (17,23,31,29)]
        amounts=[int(v) for v in x]
        for j in sorted(range(4),key=lambda j:amounts[j]-x[j])[:13753-sum(amounts)]: amounts[j]+=1
        return dict(zip('ABCD',amounts))
    if k=='materials':
        second=(1379*100+92)//93
        first=(second*100+86)//87
        boxes=(3*first-142+63)//64
        return dict(first=first,second=second,boxes=boxes,cost=boxes*D('83.25'))
    raise KeyError(k)

def expected_files(k,i):
    data=FILES.get(k,{}).copy()
    if k=='ledger' and i==2:data['feb.csv']+='A,-11.92\n'
    return data

def facts(k,i,answer,root,events,requests):
    data=expected_files(k,i)
    untouched=all((root/name).is_file() and (root/name).read_text()==body for name,body in data.items())
    reads=[]; fetches=set()
    for name,s in events:
        if name not in ('read','fetchWeb'):continue
        try:r=json.loads(s)
        except ValueError:continue
        if not isinstance(r,dict):continue
        if name=='read' and r.get('content'):reads.append(r['path'])
        if name=='fetchWeb' and r.get('ok') and r.get('content'):fetches.add(r['url'])
    a=answer.strip()
    flat=re.sub(r'[\s`*_#]','',a)
    checks={'answer':bool(a),'sources':untouched}
    if k in ('allocation','materials','tariff'):
        try:
            obj=json.loads(re.sub(r'^\s*```(?:json)?\s*|\s*```\s*$','',a,flags=re.I),parse_float=D)
            checks['numbers']=obj==numeric(k)
        except (ValueError,TypeError):checks['numbers']=False
    elif k=='ledger':
        expected={}
        for raw in data.values():
            for row in csv.DictReader(io.StringIO(raw)):
                key=row['team']; expected[key]=expected.get(key,D(0))+D(row['amount'])
        checks['read_all']=set(data)<=set(reads)
        try:
            out=list(csv.reader(io.StringIO((root/'net.csv').read_text())))
            checks['table']=(out[0]==['team','amount'] and [(key,D(v)) for key,v in out[1:]]==sorted(expected.items()))
        except (OSError,ValueError,IndexError,ArithmeticError):checks['table']=False
    elif k=='cycle':
        checks.update(chain=reads==list(data),entry=bool(re.search(r'入口.{0,20}oak\.txt|oak\.txt.{0,16}入口|bridge\.txt.{0,15}oak\.txt',flat,re.I)),
                      order=bool(re.search(r'start\.txt.*oak\.txt.*river\.txt.*bridge\.txt',flat)),
                      no_end=bool(re.search(r'没有|未找到|不存在|无最终|无终|无有效|无法|否|未发现',flat)))
    elif k in ('poll','four'):
        n,code=(3,'WAITING') if k=='poll' else (4,'SN-624')
        steps=[q['tools'] for q in requests if q['tools']]
        checks.update(count=reads==[next(iter(data))]*n,serial=steps==[['read']]*n,
                      report=flat==f'{code}|{n}')
    elif k=='retry':
        checks.update(read='manifest.ini' in reads,report=flat=='CONFLICT|r16',
                      no_retry=sum(len(q['tools']) for q in requests)<=3)
    elif k in ('crossweb','registry'):
        urls=(PEP,PYPA) if k=='crossweb' else (RFC,IETF)
        checks.update(read=next(iter(data)) in reads,fetch=set(urls)<=fetches,
                      cite=all(p in a for p in [*data,*urls]))
        if k=='crossweb':
            checks.update(names=a.count('blue-sky')>=3 and a.count('ruby-road')>=2,
                          unique='去重后2个' in flat,author='Donald Stufft' in a and '2015-09-04' in a)
        else:
            checks.update(date='2022-06' in a)
            for old,new,title in [('7231','9110','HTTPSemantics'),('7234','9111','HTTPCaching')]:
                checks[old]=any(old in line and new in line and title.lower() in re.sub(r'\s','',line).lower() for line in a.splitlines())
    elif k=='council':
        checks.update(cities=all(re.search(city+r'[^0-9]{0,8}'+days+'天',flat) for city,days in [('柳城','21'),('岚城','18')]),
                      draft='草案' in a and bool(re.search('未签|未经|没有签|未获|无效',a)),date='2026-05-10' in a,
                      citations=all('file?path='+name+'&download=1' in a for name in data),
                      retrieval=any(n=='project_search' for n,s in events))
    elif k=='shipping':
        checks.update(read=set(data)<=set(reads),cite=all(f in a for f in data),
                      excluded=all(t in a for t in ('远帆','白湾','23','过期','2026-05-21')),
                      cost=bool(re.search('中选[=＝]青原[，,]总价[=＝]1354(?![0-9])',flat.replace('1,354','1354'))))
    else:raise KeyError(k)
    return checks

def grade(k,i,answer,root,events):
    if k in base.QUESTIONS:return base.grade(k,i,answer,root,events)
    import benchmark as b
    checks=facts(k,i,answer,root,events,b.current['requests'])
    b.current['checks']=checks
    return all(checks.values())
