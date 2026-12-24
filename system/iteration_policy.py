"""供作品调度、看板和短测共用的纯函数。分配变更只在下一批生效。"""
import math
from datetime import datetime, timezone

DEFAULTS = dict(auditMinutes=5, reviewHours=2, reviewRounds=3, diagnosticVisits=50, firstReportMinutes=90,
                minArmPeople=30, missingGapPp=10, reserveFraction=.6, reserveHours=4,
                redlineRateDropPp=12, lowReachAfterHours=2, cooldownHours=2)


def iso(value):
    t = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if t.tzinfo is None:
        raise ValueError('时间必须带时区')
    return t.astimezone(timezone.utc)


def score(local, diversity, transferable, high_traffic=True):
    parts = [local, diversity, transferable]
    if not all(type(x) in (int, float) and 0 <= x <= 100 for x in parts):
        raise ValueError('候选须使用统一的 0–100 评分')
    return round(.5*local + .15*diversity + .35*transferable if high_traffic else local, 2)


def estimate(throughput, reached, delivered, local_gain, transfer, loss=0):
    """同一时间窗。local_gain 和 loss 使用同一种业务单位，不能混加秒数、概率或金额。"""
    if not all(type(x) in (int,float) and math.isfinite(x) for x in
               [throughput, reached, delivered, local_gain, transfer, loss]):
        raise ValueError('必须提供可解释的有限数值')
    if min(throughput, loss) < 0 or not all(0 <= x <= 1 for x in (reached, delivered, transfer)):
        raise ValueError('触达、实收、传导均用比例表示')
    return throughput*(reached*delivered*local_gain*transfer-loss)


def next_split(arms, risk='normal', decision='test'):
    """实际流量由发版器执行。本轮不按观察结果重抽既有玩家。"""
    if len(arms)<2 or len(set(arms))!=len(arms):
        raise ValueError('需要明确的对照组和不同处理组')
    if decision=='stop':
        return {arms[0]:1}
    if decision!='test' or risk not in ('normal','sensitive'):
        raise ValueError('仅支持原体验回退和下一批测试')
    # 共同对照。常规两组等分，敏感改动先给全部处理组合计 20%。
    n=len(arms)-1
    control=.8 if risk=='sensitive' else 1/(1+math.sqrt(n))
    return dict(zip(arms,[control]+[(1-control)/n]*n))


def reflection_due(last_at, completed, previous, now, cfg=None):
    p={**DEFAULTS,**(cfg or {})}
    return (not last_at or completed-previous>=p['reviewRounds']
            or (now-iso(last_at)).total_seconds()>=3600*p['reviewHours'])


def audit_due(last_at, now, config=None):
    """被动检查数据版本可随时执行，主动轮询按配置执行。"""
    minutes={**DEFAULTS,**(config or {})}['auditMinutes']
    if type(minutes) not in (int,float) or not math.isfinite(minutes) or minutes<=0:
        raise ValueError('轮询分钟数必须为有限正数')
    return not last_at or (now-iso(last_at)).total_seconds()>=minutes*60


def wake(previous, action, reason, version, data, now, config=None):
    """上次处理完成后记录时间与触发原因。按作品维护。失败与发布未决由执行端单独处理。"""
    if action in ('scheduled','watch'):
        return False
    if not previous or (action,reason,version)!=(previous['action'],previous['reason'],previous['version']):
        return True
    if action in ('reserve','stop') or data==previous['data']:
        return False
    if action=='close':
        return True
    cfg={**DEFAULTS,**(config or {})}
    return (now-iso(previous['at'])).total_seconds()>=3600*cfg['cooldownHours']


def open_blocks(q):
    """真正待处理的缺口。各组尚未成熟属于正常等待。"""
    return [s for s in q.get('blocks',[]) if s!='等待各组完整批次']


def evaluate(c,q,now,config=None,incident=False):
    """只返回行动与理由。重大事故由调用方从可信运行回执传入，不能由卡片自行触发。"""
    cfg={**DEFAULTS,**(config or {})}
    result={'action':'watch','reason':'等待下一批成熟结果','priority':6,'adopt':False}
    def decide(action,reason,priority):
        return dict(result,action=action,reason=reason,priority=priority)
    if incident:return decide('stop','有可复现的严重故障，优先恢复原体验并核实回执',0)
    start,end=iso(c['startsAt']),iso(c['endsAt'])
    if now<start:return decide('scheduled','等待预定起点，先核公开版本',7)
    if now>=end:return decide('close','分配窗口结束，复核新访问回退及末批结果',2)
    if not q or q.get('pendingKind')=='not_closed':
        if (now-start).total_seconds()>=60*cfg['firstReportMinutes']:return decide('repair','首个完整小时回读超过预计延迟，检查采集',1)
        return decide('watch','等待首个完整分区',6)
    if (q.get('project')!=c.get('project') or
        any(q.get('trial',{}).get(k)!=c.get(k) for k in ('id','epoch','revision','unit'))):
        return decide('repair','回读项目或批次不一致，暂停自动调流',1)
    if q.get('status') not in ('ok','partial'):
        return decide('repair','核对缺失分区与项目登记',1)
    arms=c.get('arms',['A','B'])
    data=q.get('arms',{})
    if any(a not in data for a in arms):return decide('repair','缺少登记组别的统计',1)
    visits=q.get('feed',q.get('traffic',{})).get('visits',0)
    n=q.get('sampleProgress',{}).get('identified',0)
    cap=c.get('maxUnits')
    hours=(end-now).total_seconds()/3600
    result.update(remainingHours=round(hours,2),reserve=bool((cap and n>=cap*cfg['reserveFraction']) or hours<=cfg['reserveHours']))
    issues=q.get('issues',{})
    if q.get('crossArmUnits') or any(issues.get(i) for i in ('wrongArm','ambiguousAssignment')):
        return decide('repair','归组冲突，冻结扩量并核实实际体验',1)
    if not n and visits>=cfg['diagnosticVisits'] and (now-start).total_seconds()>=3600*cfg['lowReachAfterHours']:
        return decide('diagnose','有曝光但没有分组，分解同时满足各条件的机会',2)
    checks=[data[a] for a in arms]
    blockers=open_blocks(q)
    good=(q.get('status') in ('ok','partial') and not blockers and isinstance(q.get('blocks'),list) and
          q.get('attribution')=='verified_visit_marker' and
          all(x.get('verifiedVisits',0) and x.get('versionMatched')==x.get('visits') for x in checks))
    seq=c.get('analysisPlan',{}).get('method')=='sequential_binary'
    signal=q.get('evidence',{})
    pairs=signal.get('againstControl',{'pair':signal})
    signs={x.get('status') for x in pairs.values()}
    if good and seq and '负向越界，止损' in signs:
        return decide('stop','预登记的序贯负向边界已越过，恢复对照并核对',0)
    if seq and '负向越界，止损' in signs:
        return decide('review','已有负向信号，优先核实来源和止损条件',1)
    b=q.get('binary',{}); ctrl=b.get(arms[0],{})
    malformed=False
    for arm in arms[1:]:
        alt=b.get(arm,{})
        if any(row and (any(type(row.get(k)) is not int or row[k]<0 for k in ('n','success'))
                        or type(row.get('unknown',0)) is not int or row.get('unknown',0)<0
                        or row['success']+row.get('unknown',0)>row['n']) for row in (alt,ctrl)):
            malformed=True
            continue
        if min(ctrl.get('n',0),alt.get('n',0))>=cfg['minArmPeople']:
            best=(alt['success']+alt.get('unknown',0))/alt['n']-ctrl['success']/ctrl['n']
            if best*100<=-cfg['redlineRateDropPp']:
                return decide('review','即使补齐未知仍有明显负向，立即检查止损条件',1)
    if malformed:return decide('repair','二项结果计数不完整或越界，先查数据',1)
    if any(v.get('opportunities',0)>0 and not v.get('verified') for v in checks):
        return decide('diagnose','有机会却没有实收确认，查渲染、规则或上报',1)
    if not cap:
        return decide('repair','补核本次预留样本，不按默认上限推算排期',2)
    rates=[100*v['verified']/v['opportunities'] for v in checks
           if v.get('verified') is not None and v.get('opportunities')]
    if len(rates)>1 and max(rates)-min(rates)>=cfg['missingGapPp']:
        return decide('diagnose','组间实收相差较大，核查屏宽、遮挡和重复机会',2)
    if good and seq and '正向越界，审查净收益' in signs:
        return decide('review','越过正向边界，复核留存、时长和商业化代价',2)
    if q.get('sampleProgress',{}).get('reportedLimitReached') is True:
        return decide('review','到达分析上限，保留末批观察期并准备收尾',2)
    if blockers:
        return decide('diagnose','证据不完整，核对同访版本、缺失与实收',3)
    if result['reserve']:return decide('reserve','接近预算或截止时间，预备下一方案',4)
    return result
