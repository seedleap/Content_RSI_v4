#!/usr/bin/env node
import path from 'node:path'
import process from 'node:process'
import ts from 'typescript'

try {
  const { generateDtsFile } = await import('@seedleap/loopit-codegen')
  generateDtsFile({ root: process.cwd() })
} catch {}

const args = process.argv.slice(2)
const projectArgIndex = args.findIndex((arg) => arg === '--project' || arg === '-p')
const projectFile = projectArgIndex >= 0 ? args[projectArgIndex + 1] : 'tsconfig.app.json'

if (!projectFile) {
  console.error('Missing project path after --project/-p')
  process.exit(2)
}

const projectPath = path.resolve(process.cwd(), projectFile)
const parseConfigHost = {
  useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
  readDirectory: ts.sys.readDirectory,
  fileExists: ts.sys.fileExists,
  readFile: ts.sys.readFile,
  getCurrentDirectory: ts.sys.getCurrentDirectory,
  onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
    const msg = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')
    console.error(`Config error: ${msg}`)
    process.exit(2)
  },
}

let parsed
try {
  parsed = ts.getParsedCommandLineOfConfigFile(projectPath, { noEmit: true }, parseConfigHost)
} catch (error) {
  console.error(String(error))
  process.exit(2)
}

if (!parsed) {
  console.error(`Failed to parse tsconfig: ${projectPath}`)
  process.exit(2)
}

const program = ts.createProgram({
  rootNames: parsed.fileNames,
  options: parsed.options,
  projectReferences: parsed.projectReferences,
})

const diagnostics = ts.getPreEmitDiagnostics(program)
const errorDiagnostics = diagnostics.filter(
  (diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error,
)

const formatHost = {
  getCanonicalFileName: (f) => f,
  getCurrentDirectory: ts.sys.getCurrentDirectory,
  getNewLine: () => '\n',
}

if (errorDiagnostics.length > 0) {
  const output = ts.formatDiagnosticsWithColorAndContext(errorDiagnostics, formatHost)
  process.stdout.write(output.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, ''))
}

process.exit(errorDiagnostics.length === 0 ? 0 : 1)
