"""Replays ranking rules over saved candidates, so a trial takes seconds, not minutes.

Run bench:collect first, then: python3 bench/enterpriserag/replay.py
"+5/-1" means the change fixed five questions and broke one, compared with the row named in brackets.
"""
import json
from pathlib import Path

C = json.loads((Path(__file__).parent / "data/candidates.dev.json").read_text())["questions"]


def run(q,trim_first=False,cutoffs=True,limit=6,nv=24,nk=8,konly=3,vec='today',kw='keyword',cap=3,wk=1):
    V=q[vec][:nv]; K=q[kw][:nk]; best=V[0]['sim']; m={}
    for i,r in enumerate(V):
        if cutoffs and r['sim']<best-.06: continue
        m[r['chunk']]=dict(r,s=1/(60+i),rare=False)
    for i,r in enumerate(K):
        if r['chunk'] in m: m[r['chunk']]['s']+=wk/(60+i); m[r['chunk']]['rare']=r.get('rare',False)
        elif i<konly: m[r['chunk']]=dict(r,s=wk/(60+i),rare=r.get('rare',False))
    L=sorted(m.values(),key=lambda r:-r['s'])
    def trim(L):
        if cutoffs:
            b=max([r['sim'] for r in L] or [0]); L=[r for r in L if r['rare'] or r['sim']>=.85*b]
        n={};o=[]
        for r in L:
            n[r['doc']]=n.get(r['doc'],0)+1
            if n[r['doc']]<=cap:o.append(r)
        return o
    return trim(L)[:limit] if trim_first else trim(L[:limit])
def ok(q,got): return set(q['required'])<={r['doc'] for r in got}
def report(name,cfg,prev=None):
    G=[run(q,**cfg) for q in C]; w=[ok(q,g) for q,g in zip(C,G)]
    rec=sum(len(set(q['required'])&{r['doc'] for r in g})/len(q['required']) for q,g in zip(C,G))/len(C)
    t=lambda k:'%d/%d'%(sum(x for x,q in zip(w,C) if q['type']==k),sum(q['type']==k for q in C))
    fx=f"+{sum(a and not b for a,b in zip(w,prev))}/-{sum(b and not a for a,b in zip(w,prev))}" if prev else ''
    print(f"{name:42} all {sum(w):3} {sum(w)/141:.1%} recall {rec:.1%} passages {sum(map(len,G))/141:4.1f} docs {sum(len({r['doc'] for r in g}) for g in G)/141:4.1f} {fx:8} basic {t('basic')} reworded {t('semantic')} project {t('project_related')} conflict {t('conflicting_info')} every {t('completeness')}")
    return w
if __name__ == "__main__":
    new = dict(trim_first=True, cutoffs=False)
    a = report("1 original rules", {})
    b = report("2 trim before the limit (1)", dict(trim_first=True), a)
    c = report("3 no similarity cutoffs (2)", new, b)
    for n in (10, 15, 20):
        d = report(f"4 limit {n} (3)", dict(new, limit=n), c)
        if n == 15:
            e = d
    bm = dict(new, kw="bm25", nk=24, konly=24)
    for n in (10, 15, 20):
        report(f"5 BM25, limit {n} (4, limit 15)", dict(bm, limit=n), e)
    report("  meaning only, limit 15", dict(new, limit=15, nk=0))
    report("  BM25 only, limit 15", dict(bm, limit=15, nv=1, wk=1000))
    report("  one passage per document, limit 15", dict(bm, limit=15, cap=1))
