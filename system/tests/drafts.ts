// 在本进程里开草稿的测试先导入它：草稿落在临时目录，测试结束即删，不写进用户目录。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(),'v4-test-drafts-'))
process.env.CONTENT_RSI_V4_DRAFTS_DIR = dir
process.on('exit',() => rmSync(dir,{recursive:true,force:true}))
