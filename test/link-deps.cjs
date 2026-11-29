const fs = require('node:fs')
const path = require('node:path')

const names = [
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-system-prompt',
  '@deepseek-ai/dsh-tool-executor-native',
  '@deepseek-ai/dsh-tools',
  '@deepseek-ai/schemastery',
]

const root = path.join(process.cwd(), 'node_modules', '@deepseek-ai')
fs.mkdirSync(root, { recursive: true })
for (const name of names) {
  const dir = path.dirname(require.resolve(name + '/package.json', { paths: [process.env.DSH_INSTALL_DIR] }))
  const target = path.join(root, name.split('/')[1])
  try { fs.unlinkSync(target) } catch {}
  fs.symlinkSync(dir, target, 'dir')
  console.log(name, '=>', dir)
}
