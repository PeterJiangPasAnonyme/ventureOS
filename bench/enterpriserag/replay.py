"""Replays ranking rules over saved candidates, so a trial takes seconds, not minutes.

Run bench:collect first, then: python3 bench/enterpriserag/replay.py
Add --fresh for the questions no version was tuned on.
"+5/-1" means the version fixed five questions and broke one, compared with the row above.
"""
import json
import sys
from pathlib import Path

SPLIT = "fresh" if "--fresh" in sys.argv else "dev"
C = json.loads((Path(__file__).parent / f"data/candidates.{SPLIT}.json").read_text())["questions"]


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
    print(f"{name:42} all {sum(w):3} {sum(w)/len(C):.1%} recall {rec:.1%} passages {sum(map(len,G))/len(C):4.1f} docs {sum(len({r['doc'] for r in g}) for g in G)/len(C):4.1f} {fx:8} basic {t('basic')} reworded {t('semantic')} project {t('project_related')} conflict {t('conflicting_info')} every {t('completeness')}")
    return w
# Settings for each numbered version in VERSIONS.md.
VERSIONS = {
    "1.0": {},
    "1.2": dict(trim_first=True),
    "1.3": dict(trim_first=True, cutoffs=False),
    "1.4": dict(trim_first=True, cutoffs=False, limit=15),
    "2.0": dict(trim_first=True, cutoffs=False, limit=15, kw="bm25", nk=24, konly=24),
}

if __name__ == "__main__":
    prev = None
    for version, settings in VERSIONS.items():
        prev = report(f"{version} on {SPLIT}", settings, prev)
