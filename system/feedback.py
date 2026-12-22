"""查发布回执、预检实验卡或读取单作汇总。不会发布、调流或申请推荐。
操作员在项目环境设置 LOOPIT_READER 为只读 Python 适配器的绝对路径，
可用 LOOPIT_READER_PYTHON 指定数据环境。适配器接受一条 JSON 请求，返回一条无明细的 JSON。
"""
import argparse
import datetime as dt
import hashlib
import math
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
from uuid import UUID

ROOT = Path(__file__).resolve().parents[1]
GAMES = Path(os.environ.get('CONTENT_RSI_V4_GAMES_DIR') or ROOT/'games')
FIXED_PLAY = 'fixed_first_play_gt300_v1'


class Problem(Exception):
    pass


def require(ok, message):
    if not ok:
        raise Problem(message)


def read(path, label):
    require(path.is_file() and not path.is_symlink() and
            (label=='埋点清单' or path.stat().st_size <= 1024*1024),label+' 缺失或不是常规文件')
    try:
        body = json.loads(path.read_text(encoding='utf-8-sig'))
    except (UnicodeError, ValueError, OSError):
        raise Problem(label+' 无法读取') from None
    require(isinstance(body, dict),label+' 格式有误')
    return body


def pid(value):
    try:
        require(str(UUID(value)) == value and UUID(value).int!=0, '项目 ID 无效')
        return value
    except (ValueError, AttributeError, TypeError):
        raise Problem('项目 ID 无效') from None


def legacy_binding(d,name):
    # 旧档只建立项目归属，不能用作正式发布权限或当前版本证明。
    require(not (d/'origin').is_symlink() and (d/'current').is_dir()
            and not (d/'current').is_symlink(),'旧作缺少独立源码目录')
    src=read(d/'origin/record.json','旧作原始记录')
    project=pid(src.get('projectId'))
    require(src.get('gameId')==name and project!=src.get('stagingId'),'旧作项目不一致')
    result=dict(game=name,project=project,scope='legacy_project_only',localOnly=True,
                holds=src.get('holds') or [],originRelease=src.get('releaseId'))
    if (d/'origin/verified.json').exists():
        proof=read(d/'origin/verified.json','旧作回拉记录').get('prod',{})
        require(isinstance(proof,dict) and proof.get('stable') is True,'旧作回拉未稳定')
        first,last=[proof.get(k,{}).get('publication',{}) for k in ('first','second')]
        require(all(x.get('state')=='live' and x.get('visibility')=='public' and x.get('projectId')==project
                    and x.get('taskId') for x in (first,last)) and first['taskId']==last['taskId'],'旧作两次公开核验未匹配')
        result.update(task=last['taskId'],checked=proof.get('checked'),scope='legacy_snapshot')
    else:
        g=read(d/'game.json','旧作登记')
        a=g.get('adoption') or {}
        require(g.get('gameId')==name and g.get('status')=='ready' and a.get('projectId')==project and
                a.get('stagingId')==src.get('stagingId'),'旧作登记与原始记录不一致')
    return result


def binding(name,allow_legacy=False,*,publishing=False):
    require(re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,63}',name),'作品编号无效')
    d = GAMES/name
    require(not d.is_symlink() and not (d/'releases').is_symlink(), '作品路径异常')
    if allow_legacy and (d/'origin/record.json').exists() and not (d/'releases').exists() and not (d/'releases.jsonl').exists():
        return legacy_binding(d,name)
    g = read(d/'game.json','作品记录')
    require(g.get('gameId')==name and g.get('status')=='ready' and isinstance(g.get('current'),dict),'作品尚未签收')
    prod=read(d/'releases/prod.json','prod 回执')
    receipts=[('prod',prod)]
    stage=None
    if publishing and (d/'releases/staging.json').exists():
        stage=read(d/'releases/staging.json','staging 回执')
        receipts.append(('staging',stage))
    for target,r in receipts:
        require(r.get('gameId')==name and r.get('target')==target and r.get('status')=='live'
                and r.get('step')=='release-status' and all(r.get(k) for k in ('projectId','taskId','releaseId','checkedAt','profile')),
                target+' 未确认公开，先查发布状态')
        require(all(r.get(k) and g['current'].get(k)==r[k] for k in ('runId','methodId','digest')),
                target+' 与当前成品不一致')
    pid(prod['projectId'])
    if publishing and stage is not None:
        require(prod['profile']!=stage['profile'] and prod['projectId']!=pid(stage['projectId'])
                and prod.get('coverDigest') and prod.get('coverDigest')==stage.get('coverDigest')
                and prod.get('listingDigest')==stage.get('listingDigest'),'两端回执冲突')
        pin=d/'releases'/'cover.json'
        if pin.exists():
            require(read(pin,'封面记录').get('digest')==prod['coverDigest'],'封面与公开版本不一致')
    return dict(game=name,project=prod['projectId'],release=prod['releaseId'],checked=prod['checkedAt'],liveAt=prod.get('liveAt'),
                digest=prod['digest'],task=prod['taskId'])


# 仅将审核过的定量字段交给采集器。事件名和元素限定字段出现的场景。
NUMERIC={'loop_no','load_lb','capacity_lb','snack_count','feedback_visible','attempt_no_game','duration_ms','combo_count','metres','coins','level','distance','energy','power'}
def approved(project):
    # 只有运营端的独立配置可批准新列，游戏包和实验卡不能自行放行。
    policy=os.getenv('LOOPIT_FIELD_POLICY')
    if not policy:return {}
    fields=read(Path(policy),'数值字段授权').get(project,{})
    require(isinstance(fields,dict) and all(re.fullmatch('[a-z][a-z0-9_]{0,40}',k)
        and not re.search('uid|identity|name|token|phone|email|address|(^|_)id($|_)|chat|message',k)
        and v in ('bool','int','number') for k,v in fields.items()),'字段授权格式或类型无效')
    return fields


def legacy_candidate_events(data,game):
    """A legacy file copied to the root can describe events, never authorize new fields."""
    require(isinstance(data,dict) and type(data.get('schema')) is int and data['schema']==1
            and 'events' not in data and 'schemaVersion' not in data and data.get('game')==game,
            '旧根清单的作品或版本不符')
    rows=[data.get(k) for k in ('load','firstInput','coreLoop')]
    for k in ('milestones','extra'):
        require(isinstance(data.get(k,[]),list),'旧根清单分区无效')
        rows.extend(data.get(k,[]))
    names=[]
    for row in rows:
        require(isinstance(row,dict) and all(isinstance(row.get(k),str) and
                re.fullmatch('[A-Za-z0-9][A-Za-z0-9_-]{0,127}',row[k]) for k in ('event','element')),
                '旧根清单事件或元素无效')
        names.append(row['event']+':'+row['element'])
    return list(dict.fromkeys(names))


def registration_info(d,project):
    f=d/'current/telemetry.json'
    if not f.exists():
        # 旧清单描述业务事实，match 是筛选条件，不能把其中的键直接当成获准采集的参数。
        folder=d/'current/record'
        require(not folder.is_symlink() and not folder.parent.is_symlink(),'埋点清单路径异常')
        legacy=folder/'telemetry.json'
        if not legacy.is_file():return dict(registry='missing',fields=[])
        data=read(legacy,'埋点清单')
        def label(row):
            if not isinstance(row,dict):return None
            pair=row.get('event'),row.get('element')
            if all(isinstance(k,str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,127}',k) for k in pair):
                return ':'.join(pair)
        primary=label(data.get('coreLoop'))
        facts=[data.get('load'),data.get('firstInput'),data.get('coreLoop')]
        for key in ('milestones','extra'):
            if isinstance(data.get(key),list):facts.extend(data[key])
        events=list(dict.fromkeys(label(row) for row in facts if label(row)))
        require(data.get('schema')==1 and events,'无法识别旧埋点清单')
        return dict(registry='legacy',registrySource='record/telemetry.json',fields=[],
                    primaryEvent=primary,eventCount=len(events),eventExamples=events[:8])
    data=read(f,'埋点清单')
    if 'events' not in data and data.get('schema')==1:
        events=legacy_candidate_events(data,d.name)
        c=data['coreLoop']
        return dict(registry='legacy',registrySource='telemetry.json',fields=[],
                    primaryEvent=c['event']+':'+c['element'],eventCount=len(events),eventExamples=events[:8])
    require(isinstance(data.get('events'),list),'清单格式有误')
    extra=approved(project)
    out=[]
    unlisted=set()
    for e in data['events']:
        if not isinstance(e,dict) or not isinstance(e.get('fields'),list):continue
        names=[e.get('eventType'),e.get('elementId')]
        if all(isinstance(x,str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,127}',x) for x in names):
            for k in e['fields']:
                if not isinstance(k,str):continue
                if k in NUMERIC or k in extra:out.append([*names,k])
                elif re.fullmatch('[A-Za-z][A-Za-z0-9_]{0,63}',k):unlisted.add(k)
    return dict(registry='available',fields=out,uncollectedFieldCount=len(unlisted),uncollectedFields=sorted(unlisted)[:20])


def scope():
    require(GAMES.is_dir(),'请在主目录运行或配置作品库')
    active, skipped, conflicts = {}, {}, set()
    for d in sorted(GAMES.iterdir()):
        if not d.is_dir() or not (d/'game.json').is_file():continue
        try:
            b=binding(d.name)
            try:b.update(registration_info(d,b['project']))
            except (Problem,TypeError):b.update(fields=[],registry='invalid',registryIssue=True)
            if b['project'] in active:
                conflicts.add(b['project'])
            else:
                active[b['project']]=b
        except Problem as ex:
            skipped[str(ex)]=skipped.get(str(ex),0)+1
    return dict(ready=[v for k,v in active.items() if k not in conflicts],
                excluded=skipped,conflicts=len(conflicts),mode='discovery_only')


def allocation(x):
    arms=x.get('arms',['A','B'])
    require(isinstance(arms,list) and len(arms)>=2 and all(
        isinstance(a,str) and re.fullmatch(r'[A-Za-z][A-Za-z0-9_-]*',a) and
        a not in ('U','unit','waiting','atLimit','ended','constructor','prototype') for a in arms)
        and len(set(arms))==len(arms),'arms 至少两组、名称须唯一，U 保留给未分配')
    require(x.get('controlArm',arms[0])==arms[0],'请把对照组放在 arms 首位')
    w=x.get('weights',[1]*len(arms))
    require(isinstance(w,list) and len(w)==len(arms) and all(type(v) in (int,float) and v>0 and math.isfinite(v) for v in w)
            and math.isfinite(sum(w)) and min(w)/sum(w)>=.0001,'各组应给一个正权重，份额须能用万分比表示')
    return dict(arms=arms,weights=w)


def card(path,for_plan):
    root=read(Path(path),'实验卡')
    others=root.get('parallel',[])
    retired=root.get('retire',[])
    require(isinstance(retired,list) and all(isinstance(k,str) and k.strip() for k in retired),'retire 填要停止的实验标识数组')
    require(isinstance(others,list) and all(isinstance(x,dict) and 'parallel' not in x for x in others),'parallel 需为一层实验列表')
    for x in [root,*others]:
        validate_experiment(x,for_plan)
        require(not others or x.get('analysisPlan',{}).get('method')!=FIXED_PLAY,'固定首访检验仅支持单比较')
        if x is not root:
            require(not any(k in x for k in ('project','gameId','publication','baseRelease','sourceTask')),
                    '并行实验沿用同一项目与正式回执')
            if not for_plan:require(x['revision']==root['revision'],'并行实验版本不一致')
            if for_plan and not x.get('epoch'):
                start=x.get('startsAt',root.get('startsAt'))
                end=x.get('endsAt') or (root.get('endsAt') if not x.get('maxDays') else None)
                if start and end:validate_experiment({**x,'startsAt':start,'endsAt':end},True)
    require(len({x['id'] for x in [root,*others]})==len(others)+1,'并行实验的 id 不能重复')
    require(not any(x['id'] in retired for x in [root,*others]),'同一标识不可同时开设与停止')
    return root


def components(root):
    yield root
    for x in root.get('parallel',[]):
        yield {**{k:root.get(k) for k in ('project','gameId','sourceTask','baseDigest','baseRelease','publication','localOnly','firstRelease')},**x}


def validate_experiment(x,for_plan):
    allocation(x)
    keys=('id',) if for_plan else ('id','revision','epoch')
    for k in keys:
        require(isinstance(x.get(k),str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}',x[k]),k+' 无效')
    require(x.get('unit') in ('user','room'),'缺随机单位，user 或 room')
    if for_plan:require('..' not in x['id'],'实验名不能有连续的点')
    analysis=x.get('analysisPlan',{})
    require(isinstance(analysis,dict),'analysisPlan 应为结构化对象')
    require(x.get('source','feed') in ('feed','all','posts','explore'),'source 仅支持 feed、posts、explore、all')
    for key,minimum in [('minPerArm',1),('minSuccess',0)]:
        if key in analysis:require(type(analysis[key]) is int and analysis[key]>=minimum,key+' 需为有效整数')
    if 'family' in analysis:require(isinstance(analysis['family'],str) and analysis['family'].strip(),'需提供比较族名称')
    if 'alpha' in analysis:
        alpha=analysis['alpha']
        require(type(alpha) in (int,float) and 0<alpha<1,'alpha 需在 0 到 1 之间')
    metric=x.get('metric')
    if metric is not None:
        require(isinstance(metric,dict) and all(isinstance(metric.get(k),str) and
                re.fullmatch(r'[a-zA-Z][a-zA-Z0-9_-]{0,63}',metric[k]) for k in ('event','element'))
                and type(metric.get('seconds')) is int and 0<metric['seconds']<=86400,
                '可选自动计算需要 event、element 及分配后同访观察秒数 seconds')
        if metric.get('outcomeVersion')==2:
            miss=metric.get('missElement')
            require(type(metric['outcomeVersion']) is int and x['unit']=='room' and isinstance(miss,str)
                    and re.fullmatch(r'[A-Za-z][A-Za-z0-9_-]{0,63}',miss) and miss!=metric['element'],
                    '双终局用于按房实验，请声明同名事件下互斥的成功与失败元素')
    if analysis.get('method')==FIXED_PLAY:
        require(x['unit']=='user' and x.get('shared',False) is False and not x.get('parallel')
                and x.get('arms')==['A','B'] and x.get('weights')==[1,1] and x.get('source') in ('all','feed')
                and metric is None and type(x.get('maxUnits')) is int and x['maxUnits']>=2
                and analysis.get('alpha')==.05 and not any(k in analysis for k in ('pareto','family','finalDecision')),
                '严格过300秒固定终点只供按人独立等分 A/B，请声明来源、样本上限和 alpha=0.05，不混用事件或其他终局协议')
    if not for_plan:return x
    for k in ('change','primary'):
        require(isinstance(x.get(k),str) and x[k].strip(),'检查实验卡字段 '+k)
    require(x.get('shared',x['unit']=='room')==(x['unit']=='room'),'随机单位和同伴影响须一致')
    if 'budgetException' in x:
        reason=x['budgetException']
        require(isinstance(reason,dict) and all(isinstance(reason.get(k),str) and reason[k].strip()
            for k in ('reason','evidence','source')) and re.search(r'\d',reason['evidence']),
            '超预算须提供关键理由、前期数据与可核查出处（reason、evidence、source）')
    if 'maxDays' in x:require(type(x['maxDays']) is int and x['maxDays']>0,'maxDays 须为正整数')
    if x.get('maxDays',0)>14:require('budgetException' in x,'超过 14 天须说明 budgetException')
    for k in ('maxUnits','maxPeople'):
        if k in x:require(type(x[k]) is int and len(allocation(x)['arms'])<=x[k],'预算至少覆盖每组一个单位')
        if x.get(k,0)>2000:require('budgetException' in x,'超过 2000 人须说明 budgetException')
    if x['unit']=='room' and x.get('maxUnits',0)>2000:require('maxPeople' in x,'整房超额请明确实际人数上限 maxPeople')
    if 'maxPeople' in x:require(x.get('maxUnits',0)<=x['maxPeople'],'随机单位数不能超过人数预算')
    if 'baseline' in x:require(type(x['baseline']) in (int,float) and 0<x['baseline']<1,'基线请写 0 到 1 之间的比例')
    if 'mdePp' in x:require(type(x['mdePp']) in (int,float) and 0<x['mdePp']<100,'MDE 应为绝对百分点')
    if 'expected' in x:require(isinstance(x['expected'],str) and x['expected'].strip(),'预期收益应为非空说明，未知时省略')
    dates={}
    for k in ('startsAt','endsAt'):
        if k not in x:continue
        require(isinstance(x[k],str),k+' 需要带时区的整点')
        try:date=dt.datetime.fromisoformat(x[k].replace('Z','+00:00'))
        except ValueError:raise Problem(k+' 需要带时区的整点') from None
        require(date.tzinfo and date.timestamp()%3600==0,k+' 需要带时区的整点')
        dates[k]=date
    if len(dates)==2:
        seconds=(dates['endsAt']-dates['startsAt']).total_seconds()
        require(seconds>0,'截止时间须晚于开始时间')
        if seconds>14*86400:require('budgetException' in x,'超过 14 天须说明 budgetException')
        if 'maxDays' in x:require(seconds==x['maxDays']*86400,'截止时间与分配天数冲突')
    elif 'endsAt' in x:require('maxDays' not in x,'未指定开始时间时，endsAt 和 maxDays 只填一项')
    return x


def batch_state(file):
    root=file.parent
    if (root/'cancelled.json').exists():return 'cancelled'
    if not (root/'accepted.json').exists():return 'unconfirmed'
    try:
        receipt=read(root/'accepted.json','归档回执')
        c=read(file,'实验卡')
        if (receipt.get('project') and receipt.get('publication') and
            all(receipt.get(k)==c.get(k) for k in ('project','publication')) and
            receipt.get('cardHash')==hashlib.sha256(file.read_bytes()).hexdigest()):
            return 'published'
    except (OSError,Problem):pass
    return 'mismatch'


def history(name,experiment,epoch):
    """从本地改版目录找回原卡及证据。历史查询不依赖当前公开回执。"""
    require(name and re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,63}',name),'history 需要作品编号')
    root=GAMES/name/'revisions'
    require(not root.parent.is_symlink() and not root.is_symlink(),'改版目录异常')
    items=[]
    skipped=0
    for file in sorted(root.glob('*/card.json')):
        d=file.parent
        if d.is_symlink():continue
        try:c=card(file,False)
        except (Problem,ValueError,OSError):
            skipped+=1
            continue
        for part in components(c):
            if experiment and part['id']!=experiment or epoch and part['epoch']!=epoch:continue
            row={k:part.get(k) for k in ('project','id','epoch','revision','unit','startsAt','endsAt','baseDigest','baseRelease','sourceTask','publication')}
            row.update(card=str(file),state=batch_state(file),localOnly=part.get('localOnly',False),**allocation(part))
            for key,rel in [('work','work'),('feedback','feedback.md'),('evidence','evidence'),('previous','previous'),('receipt','accepted.json')]:
                path=d/rel
                if path.exists() and not path.is_symlink():row[key]=str(path)
            if not row.get('work') and part.get('firstRelease') and (root.parent/'work/loopit').is_dir():
                row['work']=str(root.parent/'work/loopit')
            items.append(row)
    return dict(status='local_history',game=name,count=len(items),unreadable=skipped,records=items)


def provider(req):
    cmd=os.environ.get('LOOPIT_READER','')
    require(cmd and Path(cmd).is_absolute() and Path(cmd).is_file(),
            '未接只读数据端，请先核对 LOOPIT_READER；缺数据不能填零')
    exe=os.environ.get('LOOPIT_READER_PYTHON') or sys.executable
    try:
        require(len(json.dumps(req).encode())<=8192,'请求超过 8 KiB，请减少查询字段或缩短名称')
        proc=subprocess.run([exe,'-B','-X','utf8',cmd],input=json.dumps(req).encode(),
                            stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=90)
        require(len(proc.stdout)<65536,'输出超过 64 KiB，请按实验或事件拆分查询')
        reply=json.loads(proc.stdout)
    except subprocess.TimeoutExpired:
        raise Problem('读取超过 90 秒，检查连接与数据端负载') from None
    except OSError as ex:
        raise Problem('无法启动只读适配器，检查解释器及路径 '+type(ex).__name__) from None
    except ValueError:
        raise Problem(f'只读适配器未返回合法 JSON，退出码 {proc.returncode}。检查数据端运行日志') from None
    require(isinstance(reply,dict) and reply.get('status') in ('ok','partial','pending','error'),'数据端未返回有效状态')
    require(proc.returncode==0 or reply['status']=='error','数据端异常终止')
    require(reply.get('project')==req.get('project'),'回执项目不一致')
    if not req.get('trial') and req.get('source')=='all' and reply['status'] in ('ok','partial'):
        require(reply.get('attribution')=='project_all' and 'traffic' in reply,'读取器不支持全入口，不能误报为推荐流')
    if req.get('trial') and reply.get('status') in ('ok','partial'):
        require(reply.get('trial')==req['trial'],'实验回执版本或批次不符')
        require(reply.get('source','feed')==req.get('source','feed'),'实验入口与登记不符')
        if req.get('maxPeople') and req['trial']['unit']=='room':
            require('identifiedPeople' in reply.get('sampleProgress',{}),'需升级读端以核实房间实际人数')
    return reply


def diagnose(q,source):
    # 可观测的是现象。修复前还需对照上报、源分区、清单和规则。
    if q['status'] in ('pending','error'):return [q.get('pendingKind') or q.get('reason') or 'reader_error']
    scope=q.get('traffic' if source=='all' else 'feed',{})
    flags=[]
    if not scope.get('visits') and q.get('exposureEventsBySource') and source=='feed':flags.append('check_other_sources')
    if scope.get('unknown'):flags.append('unpaired_leaves')
    if q.get('field',{}).get('missingHours'):flags.append('uncollected_field')
    if q.get('field',{}).get('observed')==0:flags.append('no_field_values')
    if q.get('event') and not q.get('signals') and scope.get('visits') and q.get('page',1)==1:flags.append('no_matching_event')
    if any(q.get('issues',{}).get(k) for k in ('badTime','missingKeys','missingExposureKeys')):flags.append('check_event_keys_and_time')
    return flags


def fixed_evidence(c, receipt, q):
    """Read-only, one prespecified look. Never create a product decision."""
    def moment(s):
        d=dt.datetime.fromisoformat(s.replace('Z','+00:00'))
        require(d.tzinfo is not None,'需带时区的签收时间')
        return d
    def token(t):
        return t.astimezone(dt.timezone(dt.timedelta(hours=8))).strftime('%Y%m%d%H')
    start,end=moment(c['startsAt']),moment(c['endsAt'])
    require(receipt.get('task') and receipt.get('checked') and moment(receipt['checked'])<=start<end
            and c.get('publication') and not c.get('localOnly'),'需检查开窗前的真实签收')
    pending=dict(method=FIXED_PLAY,status='unavailable',decision=None)
    if not (q.get('status')=='ok' and q.get('blocks')==[] and q.get('attribution')=='verified_visit_marker'
            and q.get('fixedPlay')==FIXED_PLAY and q.get('snapshot') and q.get('start')==token(start)
            and q.get('publication')==c['publication'] and token(start)<q.get('untilExclusive','')<=token(end)
            and all(q.get(k)==0 for k in ('missingHours','staleHours','uncoveredHours','tailGaps','crossArmUnits'))
            and q.get('policyCount')==1 and q.get('missingEvidence')==[]):
        return dict(pending,reason='核对读端支持、原分配、签收、交付和分区')
    batch=q['binary']
    progress=q['sampleProgress']
    n=progress['includedUnits']
    if not (batch['unit']==progress['unit']=='user' and n==progress['includedPeople']
            and n<=progress['maxUnits']==c['maxUnits'] and batch['waiting']==0 and
            ((batch['atLimit'] is True and n==c['maxUnits']) or
             (batch['ended'] is True and q['untilExclusive']==token(end)))):
        return dict(pending,status='waiting',reason='未到预定终点或末批补配未完成')
    rates=[]
    for arm in ('A','B'):
        a=batch[arm]
        size,hit,missing=a['n'],a['success'],a['unknown']
        first=q['assignmentEvidence']['firstAssignedVisitPlaySeconds'][arm]
        require(all(type(v) is int and v>=0 for v in (size,hit,missing)) and size and hit+missing<=size
                and (size,hit,missing)==(first['assigned'],first['gt300'],first['unpaired']),
                '首次分配与严格过线计数不符')
        rates.append((hit/size,(hit+missing)/size))
    a,b=batch['A'],batch['B']
    require(a['n']+b['n']==n,'原分配人数不一致')
    bounds=[rates[1][0]-rates[0][1],rates[1][1]-rates[0][0]]
    if a['unknown'] or b['unknown']:
        return dict(pending,reason='存在未配离开，仅报 B 减 A 的可能范围',deltaBounds=bounds)
    # Uncorrected pooled score test and Newcombe's hybrid Wilson interval (method 10).
    def wilson(p,size):
        z=1.959963984540054
        mid=p+z*z/(2*size)
        r=z*math.sqrt((p*(1-p)+z*z/(4*size))/size)
        return (mid-r)/(1+z*z/size),(mid+r)/(1+z*z/size)
    x,y=rates[0][0],rates[1][0]
    lo_a,hi_a=wilson(x,a['n'])
    lo_b,hi_b=wilson(y,b['n'])
    delta=y-x
    pooled=(a['success']+b['success'])/n
    se=math.sqrt(pooled*(1-pooled)*(1/a['n']+1/b['n']))
    return dict(method=FIXED_PLAY,status='estimated',decision=None,snapshot=q['snapshot'],delta=delta,
                interval95=[delta-math.hypot(y-lo_b,hi_a-x),delta+math.hypot(hi_b-y,x-lo_a)],
                pValue=math.erfc(abs(delta)/(se*math.sqrt(2))) if se else None,
                sparse=min(a['n'],b['n'])*min(pooled,1-pooled)<5)


def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('action',choices=['doctor','scope','identify','history','data','plan','review'],
                    help='doctor 查数据端，scope 供采集任务发现作品，identify 识别档案，history 找回历次实验卡，data 查基础数据，plan 预检，review 查实验')
    ap.add_argument('game',nargs='?')
    ap.add_argument('--first',action='store_true',help='仅检查首发实验计划，首次公开前尚无正式项目')
    ap.add_argument('--id',help='history 按实验筛选，review 指定并行卡中的目标实验')
    ap.add_argument('--epoch',help='history 按批次筛选')
    ap.add_argument('--project',help='已登记的独立项目 ID')
    ap.add_argument('--hours',type=int,help='data 默认 24 小时，review 默认从登记起点累计')
    ap.add_argument('--until',help='UTC+8 截止整点 YYYYMMDDHH，右端不含')
    ap.add_argument('--source',choices=['feed','all'],default='feed',help='data 默认推荐流，all 用于全入口核对')
    ap.add_argument('--event',help='只展开一个游戏事件，支持 事件:元素')
    ap.add_argument('--assess',action='store_true',help='按预登记方法计算按人二项序贯提示或首访严格过300秒固定终点')
    ap.add_argument('--path',help='按同访次追踪 2 至 6 个事件，逗号分隔，每项为事件或事件:元素')
    ap.add_argument('--field',help='仅汇总已登记的白名单数值，配合 data --event')
    ap.add_argument('--page',type=int,default=1,help='data 事件排行页，每页 8 项')
    ap.add_argument('--card',help='作品档案中的实验卡 JSON')
    a=ap.parse_args()
    require(not a.assess or a.action=='review','仅 review 支持 --assess')
    require(a.source=='feed' or a.action=='data','实验按原登记入口读数，不能切换分母')
    if a.first:
        require(a.action=='plan' and not a.game and not a.project and a.card,'首发预检使用 plan --first --card 草稿')
        c=card(a.card,True)
        require(not any(k in c for k in ('project','gameId','baseRelease','publication','sourceTask','revision','epoch')),
                '首发草稿不能冒用已有项目、批次或版本')
        return dict(status='local_check_only',binding=dict(first=True),trial=dict(id=c['id'],unit=c['unit'],**allocation(c)),
                    experiments=[dict(id=x['id'],unit=x['unit'],maxUnits=x.get('maxUnits'),maxPeople=x.get('maxPeople'),extendedBudget='budgetException' in x,**allocation(x)) for x in components(c)],
                    maxUnits=c.get('maxUnits'),needsDeadline=not ('endsAt' in c or 'maxDays' in c),
                    contextToReview=[k for k in ('background','sources','rationale') if not c.get(k)])
    if a.action=='history':
        require(not any((a.project,a.card,a.event,a.path,a.field,a.until)),'history 仅按作品编号、实验标识和批次查询')
        return history(a.game,a.id,a.epoch)
    require((a.id is None or a.action=='review') and a.epoch is None,'--id 用于 history 或 review，--epoch 仅用于 history')
    if a.action=='scope':return scope()
    if a.action=='doctor':return provider({'action':'doctor'})
    require(bool(a.game)!=bool(a.project),'请只指定一个作品编号或 --project')
    b=binding(a.game,allow_legacy=True,publishing=a.action=="plan") if a.game else dict(project=pid(a.project),scope='project_only')
    if a.action=='identify':
        require(a.game and not (a.card or a.event or a.path or a.field),'identify 只使用本地作品编号')
        try:reg=registration_info(GAMES/a.game,b['project'])
        except (Problem,TypeError):reg=dict(registry='invalid',fields=[])
        return dict(status='local_check_only',binding=b,**reg)
    req=dict(action=a.action,project=b['project'],hours=24 if a.hours is None else a.hours)
    if a.source=='all':req['source']='all'
    if a.page!=1:
        require(a.page>0 and a.action=='data','仅 data 支持正整数页码')
        req['page']=a.page
    require(1<=req['hours']<=2160,'超出 90 天明细范围，请查已保存的统计和快照')
    if a.until:
        require(re.fullmatch(r'\d{10}',a.until),'截止时间格式 YYYYMMDDHH')
        try:dt.datetime.strptime(a.until,'%Y%m%d%H')
        except ValueError:raise Problem('截止时间无效') from None
        req['until']=a.until
    if a.path:
        steps=a.path.split(',')
        require(a.action=='data' and not a.event and 2<=len(steps)<=6 and
            all(re.fullmatch(r'[A-Za-z][A-Za-z0-9_-]{0,79}(?::[A-Za-z0-9][A-Za-z0-9_-]{0,127})?',v) for v in steps),
            'data --path 需指定 2 到 6 个事件，不能与 --event 共用')
        req['path']=steps
    if a.event:
        event,sep,element=a.event.partition(':')
        require(a.action=='data' and re.fullmatch(r'[A-Za-z][A-Za-z0-9_-]{0,79}',event) and
                (not sep or re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,127}',element)),'事件或元素无效，仅支持 data')
        req['event']=event
        if sep:req['element']=element
    if a.field:
        require(a.event and (a.field in NUMERIC or a.field in approved(b['project'])),'请提供事件及已登记的白名单字段')
        req['field']=a.field
    if a.action in ('plan','review'):
        require(a.card,'请用 --card 指定实验卡')
        c=card(a.card,a.action=='plan')
        require(c.get('project',b['project'] if a.action=='plan' else None)==b['project'],'实验卡与正式项目不一致')
        if a.action=='plan':
            require(c.get('gameId',a.game)==a.game,'实验卡的作品编号不一致，跨作品请另建草稿并引用原卡')
            require(a.game and (b.get('release') or b.get('localOnly')) and
                    b.get('release')==c.get('baseRelease',b.get('release')),'须按作品编号核对当前基础版')
            return dict(status='local_check_only',binding=b,trial=dict(id=c['id'],unit=c['unit'],**allocation(c)),
                    experiments=[dict(id=x['id'],unit=x['unit'],maxUnits=x.get('maxUnits'),maxPeople=x.get('maxPeople'),extendedBudget='budgetException' in x,**allocation(x)) for x in components(c)],
                        maxUnits=c.get('maxUnits'),needsDeadline=not ('endsAt' in c or 'maxDays' in c),
                        contextToReview=[k for k in ('background','sources','rationale') if not c.get(k)],
                        planHash=hashlib.sha256(json.dumps(c,sort_keys=True,ensure_ascii=False,separators=(',',':')).encode()).hexdigest(),
                        next='请在创建实验副本前指定 endsAt 或 maxDays，达到样本上限不会自动停流。'
                             if not ('endsAt' in c or 'maxDays' in c) else
                             '旧作只支持本地改版，保留原项目和版本差异。' if b.get('localOnly') else
                             '核对在服实验和实际公开成品，再决定是否改版。')
        parts=list(components(c))
        require(len(parts)==1 or a.id,'并行实验用 --id 指定要回读的一项')
        c=next((x for x in parts if not a.id or x['id']==a.id),None)
        require(c,'该卡未登记这个实验')
        req['trial']={k:c[k] for k in ('id','revision','epoch','unit')}
        if 'arms' in c or 'weights' in c:req['trial'].update(allocation(c))
        for k in ('startsAt','endsAt','metric','publication','maxUnits','maxPeople','source'):
            if k in c:req[k]=c[k]
        # 只传是否核准，不把背景、引用或理由发送给数据端。
        if c.get('budgetException'):
            validate_experiment(c,True)
            req['extendedBudget']=True
        require(a.until,'复盘必须用 --until 指定截止整点')
        zone=dt.timezone(dt.timedelta(hours=8))
        until=dt.datetime.strptime(a.until,'%Y%m%d%H').replace(tzinfo=zone)
        if c.get('startsAt'):
            begin=dt.datetime.fromisoformat(c['startsAt'].replace('Z','+00:00'))
            require(begin.tzinfo and begin.timestamp()%3600==0,'登记起点需为带时区整点')
            stop=until
            if c.get('endsAt'):
                stop=min(until,dt.datetime.fromisoformat(c['endsAt'].replace('Z','+00:00')))
            elapsed=(stop-begin).total_seconds()/3600
            require(elapsed>0 and elapsed.is_integer(),'尚无可复盘的完整小时')
            if a.assess and a.hours is not None:require(a.hours==elapsed,'--assess 必须从登记起点累计，请省略 --hours')
            if a.hours is None:req['hours']=int(elapsed)
            require(1<=req['hours']<=2160,'累计窗口超过可读明细，请用专项归档')
            req['until']=stop.astimezone(zone).strftime('%Y%m%d%H')
        else:require(not a.assess and a.hours is not None,'缺登记起点，只能显式给 --hours 诊断')
        local=Path(a.card).resolve()
        if local.name=='card.json' and local.parent.parent.name=='revisions':
            require(batch_state(local)=='published','该批次未确认发布、已取消或凭据不符，不能回读为线上实验')
        if a.assess:
            analysis=c.get('analysisPlan',{})
            if analysis.get('method')==FIXED_PLAY:
                validate_experiment(c,True)
                require(c.get('endsAt') and c.get('gameId')==a.game and not Path(a.card).is_symlink(),
                        '请用本作原冻结卡及预先登记的截止时间')
                req['fixedPlay']=FIXED_PLAY
            else:
                require(analysis.get('method')=='sequential_binary',
                        '需事先明确登记 sequential_binary 或固定首访协议。去掉 --assess，按原卡方法分析。')
    else:
        require(not a.card,'data 不接受实验卡')
    q=provider(req)
    if a.assess:
        require(a.game and not b.get('localOnly') and c.get('unit')=='user' and
                (req.get('fixedPlay') or (c.get('metric') and c.get('baseline') and c.get('mdePp'))),'请核对按人预登记协议')
        archive=GAMES/a.game/'revisions'
        path=Path(a.card).resolve()
        require(path.parent.parent==archive.resolve() and path.name=='card.json','请使用验收后生成的冻结卡')
        frozen=read(path.parent/'accepted.json','实验版回执')
        require(frozen.get('project')==b['project'] and frozen.get('publication')==c.get('publication')
                and frozen.get('cardHash')==hashlib.sha256(path.read_bytes()).hexdigest(),'该实验卡与发布归档不符')
        if req.get('fixedPlay'):
            q['fixedPlayEvidence']=fixed_evidence(c,frozen,q)
        elif q.get('status')=='ok' and q.get('blocks')==[] and q.get('attribution')=='verified_visit_marker':
            calc=runpy.run_path(str(ROOT/'.agents/skills/loopit-content-iteration/scripts/序贯复盘.py'))
            batch=q['binary']
            family=analysis.get('family')
            parts=[p for p in parts if p.get('analysisPlan',{}).get('family')==family]
            comparisons=sum(len(allocation(part)['arms'])-1 for part in parts)
            alpha=min(part.get('analysisPlan',{}).get('alpha',.05) for part in parts)
            q['evidence']=calc['compare_arms'](batch,c['baseline'],c['mdePp'],**allocation(c),
                comparisons=comparisons,alpha=alpha,minPerArm=analysis.get('minPerArm',30),
                minSuccess=analysis.get('minSuccess',10),ended=batch['atLimit'] or batch['ended'])
    if a.action=='data':
        flags=diagnose(q,a.source)
        if flags:q['diagnosis']=flags
    return dict(binding=b,query=q)


if __name__=='__main__':
    try:
        res=main()
        print(json.dumps(res,ensure_ascii=False,separators=(',',':'),allow_nan=False))
        if res.get('query',res).get('status')=='error':sys.exit(1)
    except (Problem,OSError,ValueError,OverflowError,TypeError,KeyError,AttributeError) as e:
        print(json.dumps(dict(status='blocked',reason=str(e) if isinstance(e,Problem) else '输入或本地记录异常'),ensure_ascii=False))
        sys.exit(1)
