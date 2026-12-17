"""按人独立随机、固定分配比例、每人一个固定观察期二项结果。多组逐一与对照比较。
统计量只建议证据状态，不包含发布、停服或流量写入。房间、比值、时长和收入须另选合适方案。
"""
from dataclasses import dataclass, asdict
from math import isfinite,log,log1p


@dataclass(frozen=True)
class Arm:
    n: int
    success: int
    unknown: int=0

    def __post_init__(self):
        if (any(type(x) is not int or x<0 for x in (self.n,self.success,self.unknown))
            or self.success+self.unknown>self.n):
            raise ValueError('原分配人数、成功数或未知数不合法')


def coefficients(base, mde_pp, direction):
    d=mde_pp/100
    if direction not in (-1,1) or not (0<base<1 and 0<d<1):
        raise ValueError('请核实方向、基线和绝对百分点')
    # 靠近 0 或 1 时仅缩小反方向的投注幅度，不能据此承诺该方向功效。
    delta=min(d, (1-base if direction>0 else base)*.99)*direction
    center=base+delta/2
    bet=delta/(2*center*(1-center))
    bet=max(-.63,min(.63,bet))
    # 分别对应 A 成功、A 未成功、B 成功、B 未成功。以下四项是偏差项，非概率。
    return bet, (center-1,center,1-center,-center)


def log_e(a,b,base,mde_pp,direction,margin=0.0,prob=.5):
    if not -1<=margin<=1:raise ValueError('差值超出比例范围')
    bet,values=coefficients(base,mde_pp,direction)
    # 对每个待检方向取最不利缺失补全。未成熟整批应在调用前排除，禁止只取早出现的成功。
    ka=a.success+(a.unknown if direction>0 else 0)
    kb=b.success+(b.unknown if direction<0 else 0)
    counts=(ka,a.n-ka,kb,b.n-kb)
    if not 0<prob<1:raise ValueError('分配概率无效')
    # 限于这两组后的处理概率为 prob。按相反组概率加权，归一到最大权重为 1。
    # 期望增量与 min(prob,1-prob) * (处理率 - 对照率 - margin) 同号。
    scale=max(prob,1-prob)
    factors=(prob/scale,prob/scale,(1-prob)/scale,(1-prob)/scale)
    return sum(n*log1p(bet*(w*v-margin*min(prob,1-prob))) for n,v,w in zip(counts,values,factors))


def bound(a,b,base,mde_pp,direction,threshold,prob=.5):
    lo,hi=-1.,1.
    for _ in range(56):
        mid=(lo+hi)/2
        evidence=log_e(a,b,base,mde_pp,direction,mid,prob)
        if (evidence>=threshold)==(direction>0):lo=mid
        else:hi=mid
    return (lo+hi)*50


def inspect(a,b,base,mde_pp,*,ready,alpha=.05,redline=False,stop_for_cost=False,ended=False,
            info_ok=True,prob=.5,minPerArm=30,minSuccess=10):
    if not (0<alpha<1 and isfinite(alpha)):raise ValueError('非法双向错误率')
    def result(status,**kw):
        return dict(A=asdict(a),B=asdict(b),status=status,automaticRelease=False,**kw)
    if redline:return result('立即止损，核回退状态')
    if not ready:return result('数据或操纵检验未通过，排障')
    if type(minPerArm) is not int or minPerArm<1 or type(minSuccess) is not int or minSuccess<0:
        raise ValueError('复核门槛无效')
    if min(a.n,b.n)<minPerArm or a.success+b.success<minSuccess or not info_ok:
        return result('机会成本停，未定' if stop_for_cost else '未定' if ended else '等待完整可用窗口')
    threshold=log(2/alpha)
    pos=log_e(a,b,base,mde_pp,1,prob=prob)
    neg=log_e(a,b,base,mde_pp,-1,prob=prob)
    lower=bound(a,b,base,mde_pp,1,threshold,prob)
    upper=bound(a,b,base,mde_pp,-1,threshold,prob)
    complete=not (a.unknown or b.unknown)
    diff=b.success/b.n-a.success/a.n
    if lower>upper or (pos>=threshold and neg>=threshold):status='证据冲突，暂停核查'
    elif neg>=threshold:status='负向越界，止损'
    elif pos>=threshold:status='正向越界，审查净收益'
    elif stop_for_cost:status='机会成本停，未定'
    elif ended:status='到期未定'
    else:status='继续收样'
    return result(status,deltaPp=round(100*diff,3) if complete else None,
                  missingBoundsPp=[round(100*(diff-a.unknown/a.n),3),round(100*(diff+b.unknown/b.n),3)],
                  anytimeIntervalPp=[round(lower,3),round(upper,3)],
                  logEplus=round(pos,5),logEminus=round(neg,5),logBoundary=round(threshold,5))


def compare_arms(batch,base,mde_pp,arms,weights,comparisons,alpha=.05,ended=False,**checks):
    """每组仅与预先指定的共同对照比较。并行卡共用总错误预算。"""
    if (len(arms)!=len(weights) or comparisons<len(arms)-1 or len(arms)<2 or len(set(arms))!=len(arms)
        or not 0<alpha<1 or any(not isfinite(w) or w<=0 for w in weights)):
        raise ValueError('比较数与组数不一致')
    checks.setdefault('ready',True)
    per=alpha/comparisons
    control=arms[0]
    pairs={}
    for label,weight in zip(arms[1:],weights[1:]):
        result=inspect(Arm(**batch[control]),Arm(**batch[label]),base,mde_pp,
            alpha=per,prob=weight/(weight+weights[0]),ended=ended,**checks)
        if arms==['A','B'] and comparisons==1:return result
        result.pop('A');result.pop('B')
        pairs[label]=result
    return dict(control=control,comparisons=comparisons,alphaPerComparison=per,
                againstControl=pairs,automaticRelease=False)


def replay(snapshots,base,mde_pp,max_units=None,arms=None,weights=None,comparisons=None):
    """输入按入组顺序构成的完整累计批次。正式使用须先在明细层核唯一身份和前缀不变。
    数据修订需从头重放，不把已纠正的旧累计值再次相加。
    """
    labels=['A','B'] if arms is None else arms
    allocation=[1]*len(labels) if weights is None else weights
    total=len(labels)-1 if comparisons is None else comparisons
    previous=None
    for item in snapshots:
        samples=[Arm(**item[k]) for k in labels]
        counts=tuple(n for a in samples for n in (a.success,a.n-a.success-a.unknown,a.unknown))
        if previous and any(x<y for x,y in zip(counts,previous)):
            raise ValueError('累计样本改变，需核实后从原始记录重放')
        previous=counts
        gates=dict(item['gates'])
        if 'ready' not in gates:raise ValueError('缺少本批数据质量判断')
        if max_units is not None:
            n=sum(a.n for a in samples)
            if n>max_units:raise ValueError('超出原样本上限，只送入按入组时序截取的预定前缀')
            if n==max_units:gates['ended']=True
        record=compare_arms(item,base,mde_pp,labels,allocation,total,**gates)
        yield record
        results=record['againstControl'].values() if 'againstControl' in record else [record]
        if any(r['status'] not in ('等待完整可用窗口','继续收样') for r in results):break


if __name__=='__main__':
    from argparse import ArgumentParser
    import json
    p=ArgumentParser(description=__doc__)
    p.add_argument('plan',help='本地 JSON，含 baseline、mde_pp、snapshots。每批包含各组及 gates。')
    with open(p.parse_args().plan,encoding='utf-8-sig') as f:spec=json.load(f)
    if spec.get('unit')!='user' or spec.get('outcome')!='binary_once':
        raise SystemExit('当前脚本只处理按人独立、每人一次的二项结果')
    print(json.dumps(list(replay(spec['snapshots'],spec['baseline'],spec['mde_pp'],spec.get('max_units'),
        spec.get('arms'),spec.get('weights',spec.get('allocation')),spec.get('comparisons'))),ensure_ascii=False,indent=2))
