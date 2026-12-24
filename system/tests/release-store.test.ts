import {test} from 'node:test'
import assert from 'node:assert/strict'
import {chmodSync,mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {installEnv} from '../release/loopit.ts'

test('安装环境不继承用户设置，空缓存继续走原安装',()=>{
 const plain=installEnv('relative','darwin')
 assert.deepEqual(plain,{npm_config_fetch_retries:'1',npm_config_fetch_timeout:'45000',
  npm_config_fetch_retry_mintimeout:'2000'})
 assert.deepEqual(installEnv(tmpdir(),'win32'),plain)
 assert.deepEqual(installEnv(tmpdir(),'linux'),plain)
})
test('正式构建只复用当前用户独占的 v10 缓存，依赖按副本导入',{skip:!process.getuid},t=>{
 const dir=realpathSync(mkdtempSync(join(tmpdir(),'release-store-')))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const store=join(dir,'Library/pnpm/store'),v=join(store,'v10')
 const before=installEnv(dir,'darwin')
 mkdirSync(store,{recursive:true,mode:0o700})
 assert.deepEqual(installEnv(dir,'darwin'),before)
 mkdirSync(v,{mode:0o700})
 assert.deepEqual(installEnv(dir,'darwin'),{...before,npm_config_store_dir:store,
  npm_config_package_import_method:'copy',npm_config_verify_store_integrity:'true'})
 for(const p of [store,v]){
  chmodSync(p,0o777)
  assert.deepEqual(installEnv(dir,'darwin'),before)
  chmodSync(p,0o700)
 }
 const alias=join(dir,'other')
 symlinkSync(dir,alias,'dir')
 assert.deepEqual(installEnv(alias,'darwin'),before)
})
