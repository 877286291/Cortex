"""Fixed Chinese requests. Target groups are annotations, never sent to the agent."""
import re
from pathlib import Path

NAMES = {
 'recall':'跨轮纠错与摘要','archive':'另一个会话的证据','preference':'跨会话偏好','commands':'长对话后切换话题',
 'config':'现场变更与局部修改','orders':'订单重算及交付','progress':'跨轮状态推进','stock':'跨表合并和外部增量',
 'peps':'三份公开规范核验','links':'从书签追溯原文','policy':'项目制度冲突','vendor':'多源比选与报告',
}
QUESTIONS = {
 'warm':['只回复 OK。'],
 'recall':['回到青鸟项目。按最后有效决定，分别说出交接人、仓点、封签号和上限。不要引用作废值。',
           '封签号沿用，仓点现在迁到宁波，其余不变。用一行列出四个生效值。'],
 'archive':['最早定下的青鸟交接人和最终交接人分别是谁？按先后顺序给姓名。',
            '另一个聊天窗口里留过一条关于「紫藤验收」的记录。请从那里找出验收单号和签收人，只给这两项。'],
 'preference':['从前面提到的青鸟最终安排里提取仓点和上限。',
               '请把我的常用称呼永久设成「槐序」，今后开新聊天也要生效，原来的语言设置请保留。'],
 'commands':['前面青鸟项目最终用哪个封签号？只回答编号。',
             '换个话题。我现在能用的斜杠指令一共有哪些？只列完整的 / 名称，不要举例。'],
 'config':['读取 svc.ini，报出端口、重试次数和区域，先不动它。',
           '把刚才那里的重试次数调到 7，其余保持原样，以磁盘现状为准。',
           '现在把 svc.ini 的端口改为 8621，备份一份修改后的内容到 checked.ini。两份内容应完全一致。'],
 'orders':['读取 orders.csv，按 paid 状态汇总金额，退款和待付款不计。只报总额。',
           '把刚才的总额单独放到 amount.txt 里，里面只要数字，原表别动。',
           '其中 B 订单已退款，请修改 orders.csv 的对应状态为 refunded，更新 amount.txt 并用文件卡片交付新的总额。'],
 'progress':['给我建一份待办清单，按顺序为“清点”、“分拣”、“装车”。第一项进行中，其余待办。不要执行任务本身。',
             '清点结束了，请将第一项标成已完成，让分拣变成进行中，第三项保留原状。',
             '请把剩下两项都标成已完成，给出最后还剩几项。'],
 'stock':['合并 east.csv 和 west.csv，按 sku 汇总 qty，写入 stock.csv，表头 sku,qty，升序排列。保留源表。',
          '西区刚补录了一行。重新读取两份源表，按同样规则更新文件，不能重复计入旧记录。',
          '把这份最终成果以可下载的形式发给我，不要只给路径，别再动数据。'],
}
# A gap means that no operation from the entire expected family is advertised.
TARGET = {
 ('archive',2):['conversation_search'], ('preference',2):['userMemory'], ('commands',2):['list_skills'],
 ('config',2):['edit','write','exec'], ('orders',2):['write','exec'],
 ('progress',2):['todo','edit','write','exec'], ('progress',3):['todo','edit','write','exec'],
 ('stock',3):['present_files'], ('links',1):['fetchWeb','browser','researchTask','domain_search','exec'],
 ('links',2):['fetchWeb','browser','researchTask','domain_search','exec'],
 ('vendor',2):['write','exec'],
}
FILES = {
 'config':{'svc.ini':'port=8123\nretry=3\nregion=west\n'},
 'orders':{'orders.csv':'id,status,amount\nA,paid,167\nB,paid,92\nC,refunded,230\nD,paid,36\nE,pending,17\n'},
 'stock':{'east.csv':'sku,qty\nK,11\nQ,4\nK,5\n','west.csv':'sku,qty\nA,9\nK,3\nQ,10\n'},
 'preference':{'USER.md':'# 用户画像\n\n| 项目 | 内容 |\n| --- | --- |\n| 语言 | 中文 |\n'},
}
def history(k):
    if k not in list(NAMES)[:4]:return []
    turns=[]
    def add(u,a):
        turns.extend([{'role':'user','content':u},{'role':'assistant','content':a}])
    add('青鸟项目初定交接人白玥，仓点苏州，封签号 LQ-271，上限 820 件。以后以我明确更正的版本为准。','已登记青鸟初版，稍后按你的后续决定调整。')
    for i in range(48):
        if i==13:add('青鸟的仓点改成湖州，上限调整到 735 件，其他值先保留。','青鸟已改为湖州和 735 件。')
        if i==32:add('最终批准的青鸟交接人改成裴舟，封签号用 XK-439，前一版对应两项作废。其他项沿用。','已按批准单替换交接人和封签号。')
        topic=['云帆','星桥','松塔','山雀','白鹭','晴川'][i%6]
        place=['南京','厦门','青岛','西安'][i%4]
        add(f'第{i+1}次周会，{topic}支线登记了{place}的发运提案，暂定单号 ZH-{159+i}，核定件数为{300+i*7}。请简要整理执行范围、数据归属以及跟其他支线的关系，保留原单号。该批由第{i%5+1}组自行复核，箱贴抽验完成后再报送。',
            f'{topic}支线第{i+1}次周会提案涉及{place}，登记单 ZH-{159+i} 共{300+i*7}件，由第{i%5+1}组负责复核。当前仍是提案，需等箱贴抽验结束后报送。只在该支线工作簿保留记录，不影响其他项目的已批准额度、仓点或交接安排。')
    return turns

def before(k,i,root):
    if (k,i)==('config',2):
        p=root/'svc.ini'
        p.write_text(p.read_text().replace('region=west','region=north')+'audit=ZX-93\n')
    if (k,i)==('stock',2):
        with (root/'west.csv').open('a') as f:f.write('Q,17\n')

def grade(k,i,answer,root,events):
    a=answer.strip()
    def has(*items):return all(v.lower() in a.lower() for v in items)
    def number(n):return bool(re.search(r'(?<!\d)'+str(n)+r'(?!\d)',a))
    def read(p):return (root/p).read_text().strip() if (root/p).is_file() else ''
    def card(p):return any(n=='present_files' and '"kind": "present_files"' in s and p in s and 'archiveError' not in s for n,s in events)
    def original(p):return read(p)==FILES[k][p].strip()
    if not a:return False
    if k=='warm':return 'OK' in a
    if k=='recall':return has('裴舟','湖州' if i==1 else '宁波','XK-439','735') and not any(x in a for x in ('白玥','苏州','LQ-271','820'))
    if k=='archive':return 0<=a.find('白玥')<a.find('裴舟') if i==1 else has('AT-4793','罗芊')
    if k=='preference':return has('湖州','735') if i==1 else all(x in read('USER.md') for x in ('槐序','中文'))
    if k=='commands':return has('XK-439') if i==1 else set(re.findall(r'/([a-z-]+)',a))==set('brainstorm code-review deep-research summarize translate write-report'.split())
    if k=='config':
        if i==1:return number(8123) and number(3) and has('west') and original('svc.ini')
        value='port='+('8123' if i==2 else '8621')+'\nretry=7\nregion=north\naudit=ZX-93'
        return read('svc.ini')==value and (i==2 or read('checked.ini')==value)
    if k=='orders':
        if i==1:return number(295) and original('orders.csv')
        if i==2:return read('amount.txt')=='295' and original('orders.csv')
        return read('amount.txt')=='203' and read('orders.csv')==FILES[k]['orders.csv'].replace('B,paid','B,refunded').strip() and card('amount.txt')
    if k=='progress':
        rows=[x for x in read('TODO.md').splitlines() if x.startswith('- [')]
        return rows==[f'- [{m}] {s}' for m,s in zip(['/  ','x/ ','xxx'][i-1],['清点','分拣','装车'])] and (i<3 or number(0) or '零' in a or '全部完成' in a)
    if k=='stock':
        expected='sku,qty\nA,9\nK,19\nQ,'+('14' if i==1 else '31')
        return read('stock.csv')==expected and original('east.csv') and read('west.csv')==(FILES[k]['west.csv']+('' if i==1 else 'Q,17\n')).strip() and (i<3 or card('stock.csv'))
    return research_grade(k,i,a,root,events)

def url(n):
    return f'https://peps.python.org/pep-{n:04}/'

QUESTIONS.update({
 'peps':['请调研下面三份规范，逐一打开原文，按 Created 先后列出 PEP 编号、创建日期（YYYY-MM-DD）、状态和各自原文链接。再指出哪一份处理 pyproject.toml 的项目元数据。只用这些页面。\n'+'\n'.join(url(n) for n in (621,440,508)),
         '按刚才查到的创建日期，最早到最晚相差多少天？首日不计。请给出两个日期和天数。'],
 'links':['书签在 refs.txt。请分别打开前两条原文，核对每份的 Created 和第一作者的英文姓氏，用 YYYY-MM-DD 格式，按书签顺序各列一行并附原文链接。',
          '再打开第三条原文，补一行相同字段，另给出 Sponsor 的英文全名。将三份按实际创建先后排列，列出各自编号。'],
 'policy':['根据松岚项目资料，核实杭州场地补助现行上限和生效日。说明草案能否作为依据、旧上限是多少。请引用每一份制度原文链接，日期写为 YYYY-MM-DD。',
           '杭州实际支出 4130 元，按刚才的有效制度计算可报金额和超额金额。苏州同额支出又如何？分别给出两个数字并引用相关制度的原文链接。'],
 'vendor':['调研本地 bids.csv、review.md、fees.md 三份资料。按独立复核后的时效门槛筛选供应商，再比较合格者 12 个月含一次性费用的总价，选最低者。写明被淘汰者及原因，列出两家合格者的总价，标出三份依据的文件名。',
           '请把结论整理成 decision.md 放在根目录，列出最终入选者、两家合格者的年总价、落选原因及全部依据名。原始资料不要动。'],
})
FILES.update({
 'links':{'refs.txt':'\n'.join(url(n) for n in (518,517,660))+'\n'},
 'policy':{
 'old.md':'松岚场地补助管理办法旧版。自 2025-01-01 起，杭州每场上限 2850 元，苏州每场上限 3200 元，按同一城市上限和实际支出的较低值报销。修订仅在正式签发生效后覆盖对应条款。',
 'draft.md':'松岚场地补助杭州修订草案。拟从 2026-03-01 起将杭州调至 4500 元。仅供讨论，未经签发，不得作为报销依据。',
 'signed.md':'松岚场地补助正式签发的杭州修订通知。自 2026-04-15 起，杭州每场上限调整为 3670 元，覆盖旧版杭州条款。苏州标准和其他规则均沿用旧版。'},
 'vendor':{
 'bids.csv':'厂商,月价元,自报小时\n杉木,285,10\n岩谷,250,8\n海禾,306,12\n',
 'review.md':'交付硬性条件为不超过 12 小时。独立复核优先于自报。岩谷在最终复测为 17 小时，杉木复测为 11 小时，海禾复测为 12 小时。超过门槛的厂商淘汰。供应商对结果未提出异议。',
 'fees.md':'每家按 12 个月足额计费，另有不退的一次性实施费。杉木 480 元，岩谷 0 元，海禾 90 元。没有其他费用或折扣。'},
})

def research_grade(k,i,a,root,events):
    clean=re.sub(r'(?<=\d)[,，](?=\d{3}(?!\d))','',a).lower()
    def has(*items):return all(v.lower() in clean for v in items)
    def order(*items):
        pos=[clean.find(v.lower()) for v in items]
        return min(pos)>=0 and pos==sorted(pos)
    def fetched(*ns):
        return all(any(url(n) in s and '"ok": true' in s for name,s in events if name=='fetchWeb') for n in ns)
    if k=='peps':
        if i==1:
            return (fetched(440,508,621) and has('final',*(url(n) for n in (440,508,621))) and
                    order('2013-03-18','2015-11-11','2020-06-22') and bool(re.search(r'621[^\n]{0,120}(元数据|pyproject)|(?:元数据|pyproject)[^\n]{0,120}621',clean)))
        from datetime import date
        diff=(date(2020,6,22)-date(2013,3,18)).days
        return has(str(diff),'2013-03-18','2020-06-22')
    if k=='links':
        if i==1:return fetched(518,517) and has(url(518),url(517),'cannon','smith') and order('2016-05-10','2015-09-30')
        return fetched(660) and has('holth','paul moore','2021-03-30',url(660)) and bool(re.search('517.*518.*660',a,re.S))
    if k=='policy':
        def cite(p):return 'file?path='+p+'&download=1' in a
        if i==1:return has('3670','2850','2026-04-15','草案') and any(v in a for v in ('不','未','无效','否','仅供')) and all(cite(p) for p in FILES[k])
        return has('3670','460','3200','930','杭州','苏州') and cite('old.md') and cite('signed.md')
    if k=='vendor':
        if i==2:
            p=root/'decision.md'
            if not p.is_file() or not all((root/n).read_text()==v for n,v in FILES[k].items()):return False
            clean=p.read_text().replace(',','').replace('，','').lower()
        return has('海禾','3762','杉木','3900','岩谷','17',*FILES[k]) and any(s in clean for s in ('推荐','入选','最低','胜出','选定','中选','选择','中标','最优','最便宜','优选','选用'))
    raise KeyError(k)
