import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { parseEnv } from 'node:util'
import { readControl, hash, betaConfig } from '../../apps/api/src/isolation/access.ts'
import { invite, toggle, site } from './manage.mjs'

const dir = import.meta.dirname
const read = file => readFileSync(join(dir,file),'utf8')
test('invitations are private, initially closed and preserved by toggles; both origins stay isolated', t => {
  mkdirSync(resolve('output'),{recursive:true})
  const root = mkdtempSync(resolve('output/beta-config-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const env = { ...parseEnv(read('runtime.env.example')), P2_CONTROL_FILE:join(root,'control.json'), P2_JOURNAL_DIR:root }
  assert.equal(env.P2_MAX_ACTIVE_CHATS,'1')
  assert.equal(env.MODEL_MODE,'fake')
  for (const key of Object.keys(env).filter(k => k.startsWith('FEATURE_'))) assert.equal(env[key],'false')
  invite(root,3)
  assert.throws(() => invite(root,1))
  const codes = readFileSync(join(root,'invites.txt'),'utf8').trim().split('\n')
  const control = readControl(env.P2_CONTROL_FILE)
  assert.equal(control.enabled,false)
  assert.deepEqual(control.invites,codes.map(hash))
  for (const enabled of [true,false]) {
    toggle(env.P2_CONTROL_FILE,enabled)
    assert.deepEqual(readControl(env.P2_CONTROL_FILE),{...control,enabled})
  }
  assert.equal(betaConfig(env).origin,'https://beta.prism.dayjufen.top')
  assert.doesNotMatch(site(env),/tls internal|8788|api\/internal/)
  env.P2_ORIGIN='https://next.dayjufen.top'
  assert.match(site(env),/https:\/\/next\.dayjufen\.top \{/)
  assert.doesNotMatch(site(env),/tls internal/)
  env.P2_ORIGIN='https://192.0.2.1:9443'
  assert.throws(() => site(env))
  env.P2_TEMPORARY_IP='true'
  assert.match(site(env),/https:\/\/192\.0\.2\.1:9443 \{\s+tls internal/)
  assert.match(site(env),/flush_interval -1/)
})

test('release, rollback and failed health/backup preserve the previous release and gate', () => {
  execFileSync('bash',['-ec',`
    source scripts/beta/ops.sh
    base=$(mktemp -d output/beta-ops.XXXXXXXX)
    base=$(cd "$base" && pwd)
    trap 'rm -rf "$base"' EXIT
    for id in good next broken; do
      root="$base/releases/$id"
      mkdir -p "$root/pages" "$root/apps/api/src" "$root/scripts/beta"
      touch "$root/pages/index.html" "$root/apps/api/src/serve.ts" "$root/scripts/beta/manage.mjs"
    done
    manage() {
      case "$1" in
        state) head -1 "$base/state";;
        close|open) printf '%s\\n' "$1" > "$base/state";;
        health) [[ $(readlink "$base/current") != */broken ]];;
        drain) [[ $(manage state) == close && ! -f $base/busy ]];;
      esac
    }
    systemctl() { return 0; }
    dump_pair() { [[ $(manage state) == close && ! -f $base/fail ]]; }
    # BSD mv has no -T. Replace only the OS-specific link primitive in this test.
    switch_link() { ln -sfn "$1" "$base/$2"; }
    maintain activate "$base/releases/good"
    [[ $(manage state) == close ]]
    manage open
    maintain activate "$base/releases/next"
    [[ $(readlink "$base/current") == */next && $(manage state) == open ]]
    maintain rollback
    [[ $(readlink "$base/current") == */good && $(manage state) == open ]]
    ! maintain activate "$base/releases/broken" || exit 1
    [[ $(readlink "$base/current") == */good && $(manage state) == open ]]
    touch "$base/fail"
    ! maintain activate "$base/releases/next" || exit 1
    [[ $(readlink "$base/current") == */good && $(manage state) == open ]]
    touch "$base/busy"
    ! maintain restart || exit 1
    [[ $(readlink "$base/current") == */good && $(manage state) == close ]]
  `],{stdio:'pipe'})
})
