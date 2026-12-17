"""独立回读、坏数据、跨组、时间、收益权衡与优先级。全程使用模拟汇总。"""
from datetime import datetime,timezone,timedelta
from pathlib import Path
import unittest,sys

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from iteration_policy import estimate, evaluate, reflection_due, next_split, score, wake, audit_due

class Policy(unittest.TestCase):
    def setUp(self):
        self.now=datetime(2026,1,2,tzinfo=timezone.utc)
        self.c=dict(project='p',id='first',unit='user',epoch='epoch',revision='r',maxUnits=300,
                    startsAt=(self.now-timedelta(hours=3)).isoformat(),
                    endsAt=(self.now+timedelta(hours=12)).isoformat(),analysisPlan={'method':'sequential_binary'})
        self.q=dict(status='ok',trial={k:self.c[k] for k in ('id','epoch','unit','revision')},
                    project='p',blocks=[],attribution='verified_visit_marker',feed=dict(visits=300),
                    sampleProgress=dict(identified=100),arms={k:dict(verifiedVisits=50,opportunities=50,
                    verified=50,visits=50,versionMatched=50) for k in ('A','B')})
    def decide(self):return evaluate(self.c,self.q,self.now)['action']
    def test_repair(self):
        self.assertEqual('watch',self.decide())
        self.q['trial']['epoch']='old'
        self.assertEqual('repair',self.decide())
        self.assertEqual('stop',evaluate(self.c,None,self.now,incident=True)['action'])
    def test_no_evidence(self):
        self.q['arms']['B']['verified']=0
        self.q['evidence']=dict(status='正向越界，审查净收益')
        self.assertEqual('diagnose',self.decide())
        self.q['sampleProgress']['identified']=0
        self.now+=timedelta(hours=1)
        self.assertIn('没有分组',evaluate(self.c,self.q,self.now)['reason'])
    def test_boundary(self):
        self.q['evidence']=dict(status='负向越界，止损')
        self.assertEqual('stop',self.decide())
        self.q['blocks']=['缺证']
        self.assertEqual('review',self.decide())
        self.q.update(status='partial',blocks=['等待各组完整批次'])
        self.assertEqual('stop',self.decide())
        self.q.update(status='ok',blocks=[])
        self.c['analysisPlan']['method']='exploratory'
        self.assertNotEqual('stop',self.decide())
    def test_time(self):
        self.q['sampleProgress']['identified']=180
        self.assertEqual('reserve',self.decide())
        self.assertEqual('close',evaluate(self.c,self.q,self.now+timedelta(hours=13))['action'])
        self.assertTrue(reflection_due(self.now.isoformat(),3,0,self.now))
        self.assertTrue(reflection_due(self.now.isoformat(),0,0,self.now+timedelta(hours=2)))
        self.assertFalse(reflection_due(self.now.isoformat(),2,0,self.now))
    def test_wake(self):
        record=dict(action='diagnose',reason='gap',version='x',data='m1',at=self.now.isoformat())
        def check(action='diagnose',reason='gap',version='x',data='m2',hours=1):
            return wake(record,action,reason,version,data,self.now+timedelta(hours=hours))
        self.assertFalse(check())
        self.assertTrue(check(hours=2))
        self.assertFalse(check(data='m1',hours=5))
        self.assertTrue(check('stop',data='m1'))
        self.assertTrue(check(version='x2'))
        self.assertFalse(check('watch'))
        record.update(action='reserve')
        self.assertFalse(check('reserve',hours=3))
        self.assertTrue(wake(record,'review','gap','x','m2',self.now,{}))
        record.update(action='diagnose')
        self.assertTrue(wake(record,'diagnose','gap','x','m2',self.now+timedelta(hours=1),{'cooldownHours':1}))
        self.assertFalse(wake(record,'diagnose','gap','x','m2',self.now+timedelta(hours=3),{'cooldownHours':4}))
    def test_audit(self):
        at=self.now.isoformat()
        self.assertTrue(audit_due(None,self.now))
        self.assertFalse(audit_due(at,self.now+timedelta(minutes=4)))
        self.assertTrue(audit_due(at,self.now+timedelta(minutes=5)))
        self.assertTrue(audit_due(at,self.now+timedelta(minutes=2),{'auditMinutes':2}))
        with self.assertRaises(ValueError):audit_due(at,self.now,{'auditMinutes':0})
    def test_corrupt(self):
        self.q['binary']={'A':{'n':50,'success':30},'B':{'n':50}}
        self.assertEqual('repair',self.decide())
    def test_effect(self):
        self.assertAlmostEqual(estimate(1000,.2,.5,.1,.8),8)
        self.assertEqual(score(90,30,50),67)
        self.assertEqual(score(90,30,50,False),90)
        self.assertEqual(next_split(['A','B']),{'A':.5,'B':.5})
        self.assertAlmostEqual(sum(next_split(['A','B','C'],'sensitive').values()),1)
        self.assertEqual(next_split(['A','B','C'],decision='stop'),{'A':1})
    def test_missing(self):
        self.c.pop('maxUnits')
        self.assertEqual('repair',self.decide())
        self.assertEqual(evaluate(self.c,None,self.now,{'firstReportMinutes':200})['action'],'watch')
        self.assertEqual(evaluate(self.c,None,self.now,{'firstReportMinutes':80})['action'],'repair')
    def test_three(self):
        self.c.update(arms=['A','B','C'])
        self.q['arms']['C']=dict(self.q['arms']['A'])
        self.q['binary']={'A':{'n':60,'success':30},'C':{'n':60,'success':10}}
        self.q['evidence']={'againstControl':{'B':{'status':'正向越界，审查净收益'}}}
        self.q['sampleProgress']['reportedLimitReached']=True
        self.assertEqual(evaluate(self.c,self.q,self.now)['priority'],1)
    def test_harm(self):
        self.q['binary']={'A':{'n':50,'success':30},'B':{'n':50,'success':10}}
        self.assertEqual('review',self.decide())
        self.q['binary']['B']['unknown']=16
        self.assertEqual('watch',self.decide())

if __name__=='__main__':unittest.main()
