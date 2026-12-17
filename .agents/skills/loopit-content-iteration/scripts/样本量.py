"""双侧、固定窗口的独立二项指标。使用统计量，不读取或写入线上数据。"""
import argparse
import json
import math
from statistics import NormalDist

N=NormalDist()


def plan(rate, mde_pp, qualified_per_day=None, alpha=.05, power=.8, days=None):
    """rate 取 0 到 1，mde_pp 按绝对百分点。流量是两组合计的新增独立单位。"""
    d=mde_pp/100
    if not (0<rate<rate+d<1 and 0<alpha<1 and .5<power<1):
        raise ValueError("基线、目标、显著性或把握度超出范围")
    p1=rate+d
    avg=(rate+p1)/2
    z=N.inv_cdf(1-alpha/2)
    null_sd=math.sqrt(2*avg*(1-avg))
    alt_sd=math.sqrt(rate*(1-rate)+p1*(1-p1))
    n=math.ceil(((z*null_sd+N.inv_cdf(power)*alt_sd)/d)**2)
    prob=N.cdf((math.sqrt(n)*d-z*null_sd)/alt_sd)+N.cdf((-math.sqrt(n)*d-z*null_sd)/alt_sd)
    out=dict(baseline=rate,absolute_mde_pp=mde_pp,target=p1,alpha=alpha,power=power,
             each_arm=n,total=2*n,approx_power=prob,
             sparse_warning=min(n*rate,n*(1-rate),n*p1,n*(1-p1))<10)
    if qualified_per_day is not None:
        if not (math.isfinite(qualified_per_day) and qualified_per_day>0):
            raise ValueError("每日新增去重样本必须大于零")
        out.update(qualified_per_day=qualified_per_day,estimated_days=2*n/qualified_per_day)
    if days is not None:
        if not (math.isfinite(days) and days>0):
            raise ValueError("可用时间必须大于零")
        out['daily_required']=math.ceil(2*n/days)
        if qualified_per_day is not None:
            out['expected_capacity']=math.floor(qualified_per_day*days)
            out['expected_total_enough']=out['expected_capacity']>=out['total']
    if qualified_per_day is not None:out['whole_days']=math.ceil(out['estimated_days'])
    return out


def compare(den, num, final, exposures, recovery=.10, usable=.85):
    """以相同未转化挽回比例做敏感性分析。假定边际用户以历史下游概率继续。"""
    if not (0<final<=num<den<=exposures and 0<recovery<1 and 0<usable<=1):
        raise ValueError('仅适用于已做同人顺序关联的嵌套漏斗')
    lift=(1-num/den)*recovery
    downstream=final/num
    return dict(eligible=den,conversions=num,assumed_recovery=recovery,
                retained_share=usable,downstream=downstream,
                incremental_per_1000=1000*den/exposures*lift*downstream,
                **plan(num/den,lift*100,den*usable))


def detectable_pp(rate, total_units, alpha=.05, power=.8):
    """已有样本供给时，估算可检出的绝对提升。不能当作事先对效果的预测。"""
    if not (0<rate<1 and isinstance(total_units,int) and total_units>=2):
        raise ValueError('请提供有效基线和两组合计独立人数')
    n=total_units//2
    lo,hi=0.,(1-rate)*100*(1-1e-9)
    if plan(rate,hi,alpha=alpha,power=power)['each_arm']>n:
        return None
    for _ in range(42):
        mid=(lo+hi)/2
        if plan(rate,mid,alpha=alpha,power=power)['each_arm']>n:
            lo=mid
        else:hi=mid
    return hi


def priority(tier, local, diversity=None, transferable=None):
    """同批候选使用一致的 0–100 评分标尺。未评项不能按零处理。"""
    if tier not in ('low','high'):raise ValueError('先确认作品流量档，未定时并列两种排序')
    parts=[local] if tier=='low' else [local,diversity,transferable]
    if not all(type(x) in (int,float) and 0<=x<=100 for x in parts):
        raise ValueError('未评估的分项请标待核，不能计为零分')
    return local if tier=='low' else round(.50*local+.15*diversity+.35*transferable,4)


def parse_rate(value):
    s=str(value).strip()
    if '/' in s:
        a,b=s.split('/')
        if not 0<int(a)<int(b):raise ValueError('请使用非零成功人数/总人数')
        return int(a)/int(b)
    if s.endswith('%'):return float(s[:-1])/100
    return float(s)


def allocation_plan(rate,mde,weights,alpha,power,daily,days,comparisons):
    """固定终点近似，共同对照，每项比较的显著性水平按总比较数分配。"""
    k=len(weights)
    fraction=[w/sum(weights) for w in weights]
    if k==2 and weights[0]==weights[1]:
        return plan(rate,mde,daily,alpha/comparisons,power,days)
    target=rate+mde/100
    if not 0<rate<target<1:raise ValueError("请核对基线与绝对提升幅度")
    def need(a,b):
        pool=(a*rate+b*target)/(a+b)
        se0=math.sqrt(pool*(1-pool)*(1/a+1/b))
        se1=math.sqrt(rate*(1-rate)/a+target*(1-target)/b)
        return ((N.inv_cdf(1-alpha/(2*comparisons))*se0+N.inv_cdf(power)*se1)/(target-rate))**2
    n=math.ceil(max(need(fraction[0],b) for b in fraction[1:]))
    sizes=[math.ceil(n*w) for w in fraction]
    n=sum(sizes)
    result=dict(baseline=rate,target=target,absolute_mde_pp=mde,per_arm=sizes,total=n,
                comparisons=comparisons,alpha_per_comparison=alpha/comparisons,power=power,
                sparse_warning=min(sizes)*min(rate,1-target)<10)
    if daily:result.update(estimated_days=n/daily,whole_days=math.ceil(n/daily))
    if days:result.update(daily_required=math.ceil(n/days))
    if daily and days:result.update(expected_capacity=math.floor(daily*days),expected_total_enough=daily*days>=n)
    return result


def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--groups',type=int,help='总组数，第一组作对照')
    ap.add_argument('--weights',nargs='+',type=float,help='各组相对权重，例如 2 1 1')
    ap.add_argument('--comparisons',type=int,help='同包计划比较总数，默认组数减一')
    ap.add_argument('--rate',help='基线，如 190/447、42.5% 或 0.425')
    ap.add_argument('--successes',type=int)
    ap.add_argument('--units',type=int)
    ap.add_argument('--mde-pp',type=float,nargs='+',help='希望检出的绝对提升百分点，可传多个')
    ap.add_argument('--available',type=int,help='预计能收集的各组合计独立单位数')
    ap.add_argument('--daily',type=float,help='所有组每天新增的独立合格单位数')
    ap.add_argument('--days',type=float,help='可用天数，与 --daily 一起使用时自动估计可检测幅度')
    ap.add_argument('--alpha',type=float,default=.05)
    ap.add_argument('--power',type=float,default=.8)
    a=ap.parse_args()
    try:
        if a.rate is not None:
            if a.successes is not None or a.units is not None:ap.error('基线只用一种写法')
            rate=parse_rate(a.rate)
        elif a.successes is not None and a.units is not None:
            rate=parse_rate(f'{a.successes}/{a.units}')
        else:ap.error('指定 --rate 或同时给出 --successes 和 --units')
        if not 0<rate<1:ap.error('请核实基线，稀疏或边界数据另做分析')
        if any(x is not None and (not math.isfinite(x) or x<=0) for x in [a.daily,a.days]):ap.error('日增样本和天数应为正数')
        capacity=math.floor(a.daily*(a.days or 14)) if a.daily else 2000
        standard=min(2000,math.floor(a.daily*14) if a.daily else 2000)
        budget=min(capacity,a.available) if a.available is not None and a.daily else (a.available if a.available is not None else capacity)
        if a.available is None:budget=min(2000,budget)
        available=budget if a.available is not None or (a.daily and a.days) else None
        if not a.mde_pp and available is None:ap.error('指定 --mde-pp、--available 或 --daily 与 --days')
        if a.groups is not None and a.groups<2:ap.error('至少需要两组')
        k=a.groups if a.groups is not None else len(a.weights) if a.weights else 2
        w=a.weights or [1]*k
        if len(w)!=k or k<2 or not all(0<v and math.isfinite(v) for v in w):ap.error('组数与正权重不符')
        comparisons=a.comparisons if a.comparisons is not None else k-1
        if comparisons<k-1 or not (0<a.alpha<1 and .5<a.power<1):ap.error('比较数、错误预算或功效无效')
        estimate=lambda m:allocation_plan(rate,m,w,a.alpha,a.power,a.daily,a.days,comparisons)
        out=[estimate(m) for m in a.mde_pp or []]
        for item in out:
            item.update(budget=budget,withinBudget=item['total']<=budget,requiresException=(
                item['total']>standard or budget>2000 or (a.days or 0)>14))
            if 'expected_capacity' in item:
                item.update(expected_capacity=budget,expected_total_enough=item['withinBudget'])
        if available is not None:
            if available<k:ap.error('可用样本数小于组数')
            lo,hi=0.,(1-rate)*100*(1-1e-9)
            mde=None
            if estimate(hi)['total']<=available:
                for _ in range(40):
                    mid=(lo+hi)/2
                    if estimate(mid)['total']>available:lo=mid
                    else:hi=mid
                mde=hi
            out.append(dict(available=available,detectable_pp=mde,baseline=rate,requiresException=available>2000 or (a.days or 0)>14,
                sparse_warning=min(rate,1-rate)*available*min(w)/sum(w)<10))
        print(json.dumps(out,ensure_ascii=False,indent=2,allow_nan=False))
    except (ValueError,OverflowError) as e:ap.error(str(e))


if __name__=='__main__':main()
