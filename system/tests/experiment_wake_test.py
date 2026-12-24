"""只用临时工作区和模拟收件器，不实际续接 Agent。"""
import datetime as dt
import json,sys,tempfile,unittest,subprocess,os
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from wake import run_once,Problem

class WakeTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.c=Path(temp.name)/'card.json'
        self.r=self.c.with_name('reply.json')
        self.owner='11111111-1111-4111-8111-111111111111'
        self.t=dt.datetime(2031,1,1,tzinfo=dt.timezone.utc)
        trial=dict(id='example',epoch='e1',unit='user',revision='r1')
        self.c.write_text(json.dumps(dict(**trial,project='demo',startsAt=self.t.isoformat(),
            endsAt=(self.t+dt.timedelta(hours=24)).isoformat(),
            analysisPlan=dict(method='sequential_binary'),wake=dict(deadline=True,afterHours=[2],boundary=True,sample=True,anomaly=True))))
        self.q=dict(trial=trial,project='demo',status='ok',blocks=[],attribution='verified_visit_marker',
            evidence={'againstControl':{'C':{'status':'正向越界，审查净收益'}}})
        self.calls=[]

    def poll(self,h,deliver=None):
        self.r.write_text(json.dumps(self.q))
        return run_once(self.c,None,self.r,self.owner,self.t+dt.timedelta(hours=h),
                        deliver or (lambda owner,payload:self.calls.append((owner,payload))))

    def test_progress(self):
        self.q.update(status='pending',pendingKind='not_closed')
        self.assertEqual(self.poll(1)['status'],'idle')
        self.assertEqual(self.poll(2)['signals'],['hour-2'])
        self.q.update(status='partial',pendingKind='missing_hours')
        self.assertEqual(self.poll(3)['signals'],['quality-missing_hours'])
        self.q.update(status='ok',sampleProgress={'reportedLimitReached':True})
        self.assertEqual(self.poll(4)['signals'],['sample','positive-C'])
        self.assertEqual(self.poll(5)['status'],'duplicate')
        self.assertEqual(self.poll(24)['signals'],['deadline'])
        self.assertEqual(len(self.calls),4)
        self.assertTrue(all(target==self.owner for target,_ in self.calls))
        self.q['trial']['epoch']='other'
        with self.assertRaises(Problem):self.poll(25)

    def test_waiting_for_groups_is_not_an_anomaly(self):
        self.q.update(status='partial',blocks=['等待各组完整批次'])
        self.assertEqual(self.poll(1)['status'],'idle')
        self.q['blocks']=['等待各组完整批次','gap']
        self.assertEqual(self.poll(1)['signals'],['quality-partial'])

    def test_failed_read(self):
        self.q={'status':'blocked','reason':'late'}
        result=self.poll(2,lambda *_:'核对后续分区')
        self.assertEqual(result['signals'],['hour-2','quality-blocked'])
        self.assertIsNone(result['review'])
        self.assertEqual(Path(result['answer']).read_text(encoding='utf8').strip(),'核对后续分区')
        self.r.write_text('{')
        result=run_once(self.c,None,self.r,None,self.t+dt.timedelta(hours=24))
        self.assertEqual(result['signals'],['deadline','quality-unreadable'])

    def test_cumulative_window(self):
        pid='00000000-0000-4000-8000-000000000099'
        c=dict(json.loads(self.c.read_bytes()),project=pid,endsAt='2031-01-04T00:00:00Z')
        self.c.write_text(json.dumps(c))
        fake=self.c.with_name('read.py')
        fake.write_text("import sys,json\nx=json.load(sys.stdin)\nprint(json.dumps(dict(x,status='partial')))\n")
        def review(*args):
            p=subprocess.run([sys.executable,'-B',str(Path(__file__).resolve().parents[1]/'feedback.py'),
                'review','--project',pid,'--card',str(self.c),'--until','2031010512',*args],
                env={**os.environ,'LOOPIT_READER':str(fake),'LOOPIT_READER_PYTHON':sys.executable},capture_output=True)
            return json.loads(p.stdout)
        q=review()['query']
        self.assertEqual((q['hours'],q['until']),(72,'2031010408'))
        self.assertEqual(review('--hours','1')['query']['hours'],1)
        self.assertIn('--hours',review('--hours','24','--assess')['reason'])

    def test_no_method(self):
        x=json.loads(self.c.read_bytes())
        x.pop('analysisPlan')
        self.c.write_text(json.dumps(x))
        self.assertEqual(self.poll(1)['status'],'idle')

    def test_recovery(self):
        self.q.update(status='partial',blocks=['gap'],sampleProgress={'reportedLimitReached':True})
        self.assertEqual(self.poll(1)['signals'],['sample','quality-partial'])
        self.assertEqual(self.poll(1)['status'],'duplicate')
        self.q.update(status='ok',blocks=[],evidence={})
        self.assertEqual(self.poll(1)['status'],'duplicate')
        self.q.update(status='partial',blocks=['gap'])
        self.assertEqual(self.poll(1)['signals'],['quality-partial'])

    def test_unconfirmed(self):
        def fail(*_):raise OSError('no acknowledgement')
        with self.assertRaises(OSError):self.poll(3,fail)
        with self.assertRaises(Problem):self.poll(3)
        self.assertFalse(self.calls)

if __name__=='__main__':unittest.main()
