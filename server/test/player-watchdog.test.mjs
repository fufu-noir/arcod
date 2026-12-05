import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('player watchdog checks liveness, respects maintenance, and bounds restarts', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-watchdog-'));
    const fixture = path.join(dir, 'commands.sh');
    fs.writeFileSync(fixture, `
pm2() {
  if [[ "$1" == jlist ]]; then
    printf '[{"name":"arcod-player","pm2_env":{"status":"%s"}}]' "$FIXTURE_STATUS"
  elif [[ "$1 $2" == "restart arcod-player" ]]; then
    echo restart >> "$STATE_DIRECTORY/restarts"
  else
    return 1
  fi
}
curl() {
  [[ "$FIXTURE_HEALTH" == healthy ]] || return 28
  printf '{"status":"ok","service":"arcod-player"}'
}
`);
    const run = (health = 'failed', status = 'online') => execFileSync('bash', [
        new URL('../scripts/arcod-player-watchdog', import.meta.url).pathname,
    ], {
        env: { ...process.env, STATE_DIRECTORY: dir, BASH_ENV: fixture, FIXTURE_HEALTH: health, FIXTURE_STATUS: status },
        encoding: 'utf8',
    });
    const restarts = () => fs.existsSync(path.join(dir, 'restarts'))
        ? fs.readFileSync(path.join(dir, 'restarts'), 'utf8').trim().split('\n').length : 0;
    try {
        run(); run();
        assert.equal(restarts(), 0, 'transient failure must not restart');
        run('healthy');
        assert.equal(fs.existsSync(path.join(dir, 'failures')), false);
        run(); run(); run();
        assert.equal(restarts(), 1, 'three consecutive failed checks restart only player');
        run(); run(); run();
        assert.equal(restarts(), 1, 'cooldown prevents a restart loop');
        fs.writeFileSync(path.join(dir, 'last-restart'), '0\n');
        run();
        assert.equal(restarts(), 2, 'recovery is available after cooldown');
        run('failed', 'stopped');
        run('failed', 'stopped');
        run('failed', 'stopped');
        assert.equal(restarts(), 2, 'intentional maintenance stop must remain stopped');
        assert.equal(fs.existsSync(path.join(dir, 'failures')), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
