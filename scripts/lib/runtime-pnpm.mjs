// 独立插件仓库不含上游 monorepo 的 scripts/lib。只使用宿主自带的 pnpm。
import fs from 'node:fs'
import path from 'node:path'

export function resolveRuntimePnpm(home, installDir = process.env.DSH_INSTALL_DIR) {
  const suffix = ['dependencies', 'pnpm', 'bin', 'pnpm.cjs']
  const asar = installDir && path.resolve(installDir, '../../../..')
  if (asar && path.basename(asar) === 'app.asar') {
    // 安装目录在 Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh 内。
    const resources = path.dirname(asar)
    const current = path.join(resources, 'runtime', 'primary-runtime', ...suffix)
    if (fs.existsSync(current)) return current
  }
  return path.join(home, 'dsh-runtimes', 'dsh-primary-runtime', ...suffix)
}
