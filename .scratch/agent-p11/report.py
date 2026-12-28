"""Standalone, offline drill-down, starting at the five complete paired rounds."""
import json
from pathlib import Path
from analyze import collect, GROUPS, SUPP, NAMES, prior

rows,extras,stats=collect()
all_rows=rows+extras['probe']+extras['blind']
fields='case name group suite turn rep label prompt answer preambles total seconds first_visible_s final_start_s calls arguments success raw_success fails error toolLoopStopped calculationChecks calculationMismatches calculationCorrections readOnlyTurn quoteVerified reportVerified amountVerified editComplete deliveryComplete budgetChanges projectContext completeHits reusedOutput modelResultChars roundingRetry crossTurnHits contextPages toolStopReason formatRetry formatNormalized batch_calls retry reused state'.split()
def slim(r):
    return {**{k:r.get(k) for k in fields},'requests':[{k:q[k] for k in ('visible','total','tools','effort')} for q in r['requests']]}
arms=[{(r['group'],*prior.key(r)):slim(r) for r in all_rows if r['arm']==a} for a in 'AB']
pairs=[[a,arms[1][k]] for k,a in arms[0].items()]
payload=json.dumps([stats,pairs,{**GROUPS,**SUPP},NAMES],ensure_ascii=False,separators=(',',':')).replace('<',r'\u003c')
page=Path(__file__).with_name('template.html').read_text()
Path('report.html').write_text(page.replace('/*DATA*/',payload))
