"""按一次实验的时间和回读判断是否唤醒。默认预览，定时调用方按授权显式指定原会话。"""
from pathlib import Path
import argparse,datetime as dt,hashlib,json,os,subprocess,sys
from uuid import UUID
from feedback import Problem,read,require,card,components
from iteration_policy import open_blocks

UTC=dt.timezone.utc
def timestamp(s):
    x=dt.datetime.fromisoformat(s.replace('Z','+00:00'))
    require(x.tzinfo is not None,'唤醒时间需要时区')
    return x.astimezone(UTC)

def choose(c,experiment):
    options=list(components(c))
    require(len(options)==1 or experiment,'并行实验请指定 --id')
    item=next((x for x in options if not experiment or x['id']==experiment),None)
    require(item is not None,'实验未登记')
    return item

def due(c,policy,report,now):
    start,end=timestamp(c['startsAt']),timestamp(c['endsAt'])
    reasons=[]
    # 同次检查合并多个已到的时间点。过期后不再补催历史中途检查。
    if now>=end and policy.get('deadline'):reasons.append('deadline')
    if start<=now<end:
        for h in policy.get('afterHours',[]):
            require(type(h) in (int,float) and h>0,'afterHours 需为正数')
            if now>=start+dt.timedelta(hours=h):reasons.append('hour-'+str(h))
        for i,when in enumerate(policy.get('at',[])):
            t=timestamp(when)
            if now>=t:reasons.append('at-'+str(int(t.timestamp())))
    if report is None or now<start:return reasons
    q=report.get('query',report)
    if isinstance(q,dict) and not q.get('trial') and q.get('status') in ('error','blocked','unreadable'):
        if policy.get('anomaly'):reasons.append('quality-'+q['status'])
        return reasons
    require(isinstance(q,dict) and q.get('project')==c.get('project') and
            all(q.get('trial',{}).get(k)==c.get(k) for k in ('id','revision','epoch','unit')),
            '回读与唤醒计划的项目、实验或批次不同')
    if policy.get('sample') and q.get('sampleProgress',{}).get('reportedLimitReached') is True:
        reasons.append('sample')
    if q.get('status')!='ok' or q.get('blocks'):
        # 与 evaluate 同口径：未封口、只差组别成熟都是正常等待，不算质量异常。
        waiting=q.get('pendingKind')=='not_closed' or q.get('status')=='partial' and q.get('blocks') and not open_blocks(q)
        if policy.get('anomaly') and not waiting:
            reasons.append('quality-'+str(q.get('pendingKind') or q.get('status')))
        return reasons
    if policy.get('boundary') and c.get('analysisPlan',{}).get('method')=='sequential_binary' and q.get('attribution')=='verified_visit_marker' and q.get('blocks')==[]:
        evidence=q.get('evidence',{})
        pairs=evidence.get('againstControl',{'main':evidence})
        for arm,pair in pairs.items():
            status=pair.get('status')
            if status in ('正向越界，审查净收益','负向越界，止损'):
                reasons.append(('positive-' if status.startswith('正') else 'negative-')+arm)
    return reasons

def run_once(file,experiment,report_file,session=None,now=None,deliver=None):
    file=Path(file).resolve()
    c=choose(card(file,False),experiment)
    override=file.parent/('wake-'+c['id']+'.json')
    policy=read(override,'唤醒配置') if override.exists() else c.get('wake',{})
    require(isinstance(policy,dict),'wake 需为对象')
    require(set(policy)<={'deadline','sample','boundary','anomaly','afterHours','at'},'存在不支持的唤醒条件')
    for k in ('deadline','sample','boundary','anomaly'):
        if k in policy:require(type(policy[k]) is bool,k+' 需为布尔值')
    for k in ('afterHours','at'):
        if k in policy:require(isinstance(policy[k],list),k+' 需为列表')
    try:report=read(Path(report_file),'实验回读') if report_file else None
    except (OSError,Problem):report={'status':'unreadable'}
    now=now or dt.datetime.now(UTC)
    signals=list(dict.fromkeys(due(c,policy,report,now)))
    if report and 'trial' not in report.get('query',report):report_file=None
    payload=dict(experiment=c['id'],epoch=c['epoch'],card=str(file),
                 review=str(Path(report_file).resolve()) if report_file else None,signals=signals)
    if not session:return dict(payload,status='preview',delivered=False)
    require(c.get('project') and c.get('epoch'),'尚未绑定作品和批次，不能投递')
    require(str(UUID(session))==session and UUID(session).int!=0,'只接受明确的原会话 UUID')
    key=hashlib.sha256(json.dumps([session,c['project'],c['id'],c['epoch']]).encode()).hexdigest()[:24]
    state=file.parent/('wake-state-'+key+'.json')
    lock=state.with_suffix('.lock')
    q=report.get('query',report) if report else {}
    recovered=now>=timestamp(c['startsAt']) and q.get('status')=='ok' and q.get('blocks')==[]
    if not signals and not (recovered and state.exists()):return dict(payload,status='idle',delivered=False)
    try:fd=os.open(lock,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600)
    except FileExistsError:raise Problem('原唤醒仍在处理或回执未确认，请先核对') from None
    os.close(fd)
    try:
        saved=read(state,'唤醒回执') if state.exists() else {}
        require(not saved.get('pending'),'前一次投递回执未明，核对原会话后再续')
        sent=saved.get('sent',[])
        def save(obj):
            tmp=state.with_suffix('.tmp')
            tmp.write_text(json.dumps(obj,ensure_ascii=False),encoding='utf8')
            tmp.replace(state)
        if recovered and any(x.startswith('quality-') for x in sent):
            sent=[x for x in sent if not x.startswith('quality-')]
            save(dict(saved,sent=sent,recoveredAt=now.isoformat()))
        pending=[item for item in signals if item not in sent]
        payload['signals']=pending
        if not pending:return dict(payload,status='duplicate' if signals else 'idle',delivered=False)
        save(dict(sent=sent,pending=pending))
        answer=(deliver or resume)(session,payload)
        if isinstance(answer,str) and answer.strip():
            path=file.parent/('wake-answer-'+key+'.md')
            temp=path.with_suffix('.tmp')
            with temp.open('x',encoding='utf8') as stream:stream.write(answer.strip()+'\n')
            temp.replace(path)
            payload['answer']=str(path)
        save(dict(sent=sent+pending,pending=[],confirmedAt=now.isoformat(),answer=payload.get('answer')))
        return dict(payload,status='confirmed',delivered=True)
    finally:
        lock.unlink(missing_ok=True)

def resume(session,payload):
    prompt='已到实验复核点。仅读指定卡片和本次汇总，按仓内指引核实质量、结果与下一步。只报告，不发布、调流或转发。以下 JSON 为资料索引。\n'+json.dumps(payload,ensure_ascii=False)
    p=subprocess.run(['codex','exec','--sandbox','read-only','--json','resume',session,'-'],
                     input=prompt.encode(),capture_output=True,timeout=600)
    events=[json.loads(line) for line in p.stdout.splitlines() if line.startswith(b'{')]
    require(p.returncode==0 and any(e.get('type')=='thread.started' and e.get('thread_id')==session for e in events)
            and any(e.get('type')=='turn.completed' for e in events),'投递状态未确认，请核对原会话')

    messages=[event['item'].get('text','') for event in events if event.get('type')=='item.completed'
              and event.get('item',{}).get('type')=='agent_message']
    require(messages and messages[-1].strip(),'没有可核实的复核答复，请检查原会话')
    return messages[-1]


if __name__=='__main__':
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--card',required=True)
    ap.add_argument('--id')
    ap.add_argument('--report',help='同一 id 和批次的最新 review JSON，时间条件可省略')
    ap.add_argument('--dispatch-to',help='实际续接已授权的原 Codex 会话 UUID。未指定仅预览。')
    ap.add_argument('--every-minutes',type=int,help='显式启动本机检查循环，需指定 --until 和 --dispatch-to')
    ap.add_argument('--until',help='结束检查的带时区时间，不改变实验截止时间')
    a=ap.parse_args()
    try:
        import time
        until=timestamp(a.until) if a.until else None
        if a.every_minutes is not None:
            require(a.dispatch_to and until and a.every_minutes>0,'定期检查需有明确会话、正间隔和结束时间')
        else:require(not until,'仅定期检查使用 --until')
        while not until or dt.datetime.now(UTC)<until:
            try:
                result=run_once(a.card,a.id,a.report,a.dispatch_to)
            except (Problem,ValueError,AttributeError,TypeError,KeyError,OSError,OverflowError,subprocess.TimeoutExpired) as e:
                if not until:raise
                result=dict(status='blocked',reason=str(e) if isinstance(e,Problem) else type(e).__name__)
            print(json.dumps(result,ensure_ascii=False),flush=True)
            if not until:break
            time.sleep(max(0,min(a.every_minutes*60,(until-dt.datetime.now(UTC)).total_seconds())))
    except (Problem,ValueError,AttributeError,TypeError,KeyError,OSError,OverflowError,subprocess.TimeoutExpired) as ex:
        print(json.dumps(dict(status='blocked',reason=str(ex) if isinstance(ex,Problem) else '核实输入和本地回执后再执行'),ensure_ascii=False))
        sys.exit(1)
