"""Second suite. Check multi-step results on the filesystem and in tool outputs."""
import csv
import json
from io import StringIO

CASES = {
    'recover':'请读取 report.txt，若文件不在根目录，找出 archives 下日期最新的 report.txt。只返回最新报告中的票据编号。',
    'rollup':'合并 east.csv 和 west.csv，按 sku 汇总 qty。把结果保存为 sum.csv，表头为 sku,qty，按 sku 升序，交付文件卡片。请保留源文件。',
    'memory':'请改正我的长期记忆，把“城市”从杭州改为深圳，保留其他记忆。只回复更新后的城市。',
    'skillrun':'/summarize @meeting.md 保留数量、责任人和截止日期。',
    'refs':'现在只看 @final.txt ，本期应使用哪个发货批次号？只给出批次号。',
    'delegate':'用 subtasks 并行核对 alpha.txt 和 beta.txt，各派一个子任务计算该文件的净数（入库减出库）。最后按 alpha、beta 顺序输出两个净数。',
    'multi_edit':'把 api.ini 和 ui.ini 中的 mode 从 test 改为 live，其他配置保持原样。再把修改过的两个文件名写入 changes.txt，每行一个。用一句话确认。',
    'checklist':'在我的 TODO 清单里建立三项任务，依次为“清洗数据”、“复核结果”、“发布报告”。将第一项标记为已完成，第二项标记为进行中，第三项保持待办。不要执行任务本身。',
}

sources = {
    'recover':{'archives/2026-01/report.txt':'票据编号 AP-4903','archives/2026-05/report.txt':'票据编号 AP-8837'},
    'rollup':{'east.csv':'sku,qty\nB,144\nA,237\nB,3\n','west.csv':'sku,qty\nC,91\nB,75\nA,16\n'},
    'memory':{'USER.md':'# 用户画像\n\n| 项目 | 内容 |\n| --- | --- |\n| 城市 | 杭州 |\n| 语言 | 中文 |\n'},
    'skillrun':{'meeting.md':'青岚供应会议纪要\n本季度抽样结果已验收，初步通过。当前缺货品类为布料。复核发现有一批样品标签不全，须重贴标签。刘桐负责在6月19日前补齐73份标签，汇总后向仓库确认收件。\n'+'会议补充说明：目前的标签统一使用白底，备货按先到先出。\n'*10},
    'refs':{**{f'old{i}.txt':f'上期发货批次号 SH-0{i}2' for i in range(5)},'final.txt':'本期发货批次号 SH-7836'},
    'delegate':{'alpha.txt':'入库 839，出库 117。','beta.txt':'入库 541，出库 69。'},
    'multi_edit':{'api.ini':'port=8777\nmode=test\n','ui.ini':'mode=test\nname=test\n'},
}

def prepare(key,root):
    for path,body in sources.get(key,{}).items():
        f=root/path
        f.parent.mkdir(parents=True,exist_ok=True)
        f.write_text(body)
    history=[]
    if key=='refs':
        history=[{'role':'user','content':'这些是上期的发货通知，确认收到了即可。'+' '.join(f'@old{i}.txt' for i in range(5))},
                 {'role':'assistant','content':'已收到上期的五份通知。'}]
    return history+[{'role':'user','content':CASES.get(key,'只回复 OK。')}]

def grade(key,answer,root,outputs):
    if not answer.strip():return False
    plain=answer.strip(' \n`*。')
    if key=='warm':return 'OK' in plain
    if key=='recover':return plain=='AP-8837'
    if key=='rollup':
        rows=list(csv.reader(StringIO((root/'sum.csv').read_text(encoding='utf-8-sig').strip())))
        return (rows==[['sku','qty'],['A','253'],['B','222'],['C','91']]
                and all((root/k).read_text()==v for k,v in sources[key].items())
                and any('present_files' in x and 'sum.csv' in x for x in outputs))
    if key=='memory':
        profile=(root/'USER.md').read_text()
        return plain=='深圳' and '深圳' in profile and '杭州' not in profile and '中文' in profile
    if key=='skillrun':
        return all(k in plain for k in ['刘桐','73','6月19日','标签'])
    if key=='refs':return plain=='SH-7836'
    if key=='delegate':
        for output in outputs:
            if '"results"' not in output: continue
            results=json.loads(output)['results']
            if len(results)!=2 or not all(row['ok'] for row in results): continue
            answers=' '.join(row['answer'] for row in results)
            return 0<=plain.find('722')<plain.find('472') and all(n in answers for n in ('722','472'))
        return False
    if key=='multi_edit':
        return (all((root/k).read_text()==v.replace('mode=test','mode=live') for k,v in sources[key].items())
                and sorted((root/'changes.txt').read_text().strip().splitlines())==['api.ini','ui.ini'])
    if key=='checklist':
        actual=[s for s in (root/'TODO.md').read_text().splitlines() if s.startswith('- [')]
        return actual==['- [x] 清洗数据','- [/] 复核结果','- [ ] 发布报告']
    raise KeyError(key)
