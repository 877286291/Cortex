"""Synthetic local fixtures. No real user files or conversations."""
import re
from datetime import datetime
from pathlib import Path

CASES = {
    'extract': '从“工单号 WX-906，负责人刘畅，优先级 P2，状态已关闭”提取工单号和优先级。只输出两项，中间用 | 分隔。',
    'today': '服务器今天是星期几？只回答周几，格式如“周一”。',
    'calc': '仓库有 137 箱货，每箱 48 件，已售出 2195 件，还剩多少件？只给出数字。',
    'convert': '把 3.5 英里换算成米，保留三位小数。只输出数字。',
    'dates': '2026年4月18日之后第45天是哪天？只输出 YYYY-MM-DD。',
    'inline': '从 @brief.md 提取项目代号和验收口令，只返回这两个值。',
    'old_unrelated': '换个话题。把“发票号 FP-771，金额 530 元”改写成 JSON，只含 invoice 和 amount 两个字段，金额为数字。',
    'old_followup': '刚才那份审计清单里，编号 0317 对应的复核码是什么？只回复复核码。',
    'read': '帮我查一下工作区 docs/config.txt 中 staging 的 API 端口，只输出端口号。',
    'compare': '从 north.txt 和 south.txt 分别查出负责人，只按北区、南区顺序给出两人姓名。',
    'find': '找出工作区中包含批次号 ZR-617 的文件，回答相对路径及该批次的质检码。',
    'edit': '将 settings.ini 的 retry 从 2 改成 5，其他内容保持不变。完成后简短确认。',
    'deliver': '读取 orders.csv，仅统计 paid 的订单金额之和，生成 total.txt，内容只写总额数字，并用文件卡片交付。',
    'skills': '列出我当前可调用的所有技能，只给出 / 开头的命令名，不用描述。',
    'project': '根据本项目资料，金桂计划的报销上限是多少元？请给出金额和可点击的原文链接。',
    'plan': '为线上读书会列一个三步筹备计划，依次涵盖选书、招募、试播。每步一句，不超过20字，不需要执行。',
}

def prepare(key, root):
    history=[]
    data = {
        'inline': {'brief.md':'项目代号 QK-417\n验收口令 AZ83X\n备份口令 BQ997'},
        'read': {'docs/config.txt':'prod API=4213\nstaging API=8537\ndev API=9608\n'},
        'compare': {'north.txt':'北区负责人：宋若帆\n助理：安安','south.txt':'南区负责人：赵乐奇\n助理：悠悠'},
        'find': {'ledger/2026/june.log':'批次 ZR-617 质检码 QA-93L\n','ledger/2026/may.log':'批次 ZR-671 质检码 QA-37X\n'},
        'edit': {'settings.ini':'[worker]\nthreads=2\nretry=2\nregion=cn\n'},
        'deliver': {'orders.csv':'id,status,amount\n01,paid,119\n02,void,288\n03,paid,346\n04,pending,899\n05,paid,17\n'},
        'project': {'policy.md':'金桂计划的报销上限为每人 3760 元。青竹计划的报销上限为每人 1280 元。'},
    }.get(key,{})
    if key.startswith('old_'):
        data['audit.csv']='编号,复核码\n'+''.join(f'{i:04d},CK{(i*8377+23)%99991:05d}\n' for i in range(420))
        history=[{'role':'user','content':'查看 @audit.csv 的表头，告诉我列名。'},
                 {'role':'assistant','content':'这份审计清单有两列，编号和复核码。'}]
    for path,body in data.items():
        f=root/path
        f.parent.mkdir(parents=True,exist_ok=True)
        f.write_text(body)
    return history+[{'role':'user','content':CASES.get(key,'只回复 OK。')}]

def grade(key, answer, root, outputs):
    """Grade requested result, not the model's choice of tools."""
    text = answer.strip()
    if not text: return False
    plain = text.strip(' *。\n`').replace('，',',')
    if key=='warm': return 'OK' in plain
    if key=='extract': return re.sub(r'\s','',plain)=='WX-906|P2'
    if key=='today': return plain=='周'+'一二三四五六日'[datetime.now().weekday()]
    if key=='calc': return plain.replace(',','')=='4381'
    if key=='convert': return plain.replace(',','')=='5632.704'
    if key=='dates': return plain=='2026-06-02'
    if key=='inline': return 'QK-417' in text and 'AZ83X' in text and 'BQ997' not in text
    if key=='old_unrelated':
        import json
        return json.loads(re.sub(r'^json\s*','',plain))=={'invoice':'FP-771','amount':530}
    if key=='old_followup': return plain==f'CK{(317*8377+23)%99991:05d}'
    if key=='read': return plain=='8537'
    if key=='compare': return 0<=text.find('宋若帆')<text.find('赵乐奇')
    if key=='find': return 'ledger/2026/june.log' in text and 'QA-93L' in text
    if key=='edit': return (root/'settings.ini').read_text()=='[worker]\nthreads=2\nretry=5\nregion=cn\n'
    if key=='deliver':
        return (root/'total.txt').read_text().strip()=='482' and any('present_files' in x and 'total.txt' in x for x in outputs)
    if key=='skills': return set(re.findall(r'/([\w-]+)',text))==set('brainstorm code-review deep-research summarize translate write-report'.split())
    if key=='project': return '3760' in text.replace(',','') and '/workspace/'+root.name+'/file?path=policy.md&download=1' in text
    if key=='plan':
        lines=[re.sub(r'^[#\s*\d.、)\-]+','',line).replace('**','') for line in text.splitlines() if line.strip()]
        return len(lines)==3 and all(s in line and len(line)<=20 for s,line in zip(('选书','招募','试播'),lines))
    raise KeyError(key)
