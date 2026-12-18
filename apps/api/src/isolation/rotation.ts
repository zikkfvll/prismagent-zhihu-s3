import { lstatSync, readdirSync, realpathSync, unlinkSync } from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'

const backup = /^prism-beta-(\d{13})-[0-9a-f]{16}-(primary|evaluation)\.sql\.gz$/
const limit = 7 * 86_400_000

// This directory contains only offline content backups, never the control
// file or the independent deletion log. Ignore unrelated files and links.
export function rotateBackups(path:string,journalDir:string,now=Date.now()) {
  const stat=lstatSync(path)
  const first=realpathSync(path)+sep,second=realpathSync(journalDir)+sep
  if (!isAbsolute(path) || !stat.isDirectory() || stat.mode & 0o077 ||
      first.startsWith(second) || second.startsWith(first)) throw new Error('unsafe_backup_path')
  let removed=0
  for (const file of readdirSync(path)) {
    const match=backup.exec(file)
    if (!match || Number(match[1])>now-limit) continue
    const source=join(path,file)
    if (!lstatSync(source).isFile()) continue
    unlinkSync(source)
    removed++
  }
  return removed
}
